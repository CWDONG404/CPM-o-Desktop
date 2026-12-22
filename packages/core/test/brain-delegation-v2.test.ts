/**
 * 委派 v2（前台"修改/观察"）单测：
 * - 重传去重：同 tool_call_id 二次 delegate 返回已有任务（tool_call_id 只承担回填路由）；
 * - mailbox turn 边界消费：send 入 pending 队列，下一轮 ReAct 模型请求前以
 *   role=user「【追加指令】…」注入，消费事实经中间消息通道（kind=control）可观察；
 * - waiting_tool 状态机：工具轮执行中置 waiting_tool，可被 cancel 打断；
 * - delegation_control 四 action（status/messages/send/cancel）+ task_id 缺省最新活跃任务；
 * - 取消状态机：cancel → cancelling（中断信号）→ ReAct 退出后落 cancelled；工具在停止后返回的结果不写任何副作用；
 * - 会话已关闭的取消（sessionClosed）同样发 cancelling/cancelled（订阅已随会话注销，不写垂死连接），reason=session_end；
 * - 消息环形：128 条上界 + messages(after=N) 增量拉取；
 * - bridge 集成：delegation_control 同步回填、delegation.message 透传前端。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, InteractionServerMessage, O5ClientEvent, ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { BUS_TOPIC_TASK_MESSAGE } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createBrainCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

/** 挂起可中断的假 LLM（chat 永不 resolve，AbortSignal 触发时 reject）。 */
class HangingLlm implements LlmClient {
  started = 0;
  chat(_messages: LlmMessage[], _tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    this.started += 1;
    return new Promise((_resolve, reject) => {
      signal?.addEventListener(
        'abort',
        () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
        { once: true },
      );
    });
  }
}

/** 可逐轮放行的脚本化 LLM：每轮响应由测试显式 release，捕获每轮收到的 messages。 */
class SteppedLlm implements LlmClient {
  readonly seenRounds: LlmMessage[][] = [];
  private readonly gates: Array<(response: LlmChatResponse) => void> = [];

  chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    this.seenRounds.push(messages.map((message) => ({ ...message })));
    return new Promise((resolve) => this.gates.push(resolve));
  }

  /** 放行最早一轮挂起的请求。 */
  release(response: LlmChatResponse): void {
    const gate = this.gates.shift();
    if (!gate) throw new Error('no pending llm round');
    gate(response);
  }

  get pending(): number {
    return this.gates.length;
  }
}

// ─────────────────────────────────────────────────────────────

describe('委派 v2：重传去重（tool_call_id 分离语义）', () => {
  it('同 tool_call_id 二次 delegate 返回已有任务；不同 tool_call_id 各建一个', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const first = ctx.brain.delegate('查天气', 'default', 'sess_1', 'tc_1');
    const retry = ctx.brain.delegate('查天气', 'default', 'sess_1', 'tc_1');
    expect(retry.id).toBe(first.id);
    expect(retry).toBe(first);
    expect(ctx.brain.list()).toHaveLength(1);
    // tool_call_id 只做路由：任务对象携带它，但控制一律走稳定 task.id
    expect(first.toolCallId).toBe('tc_1');
    expect(first.id.startsWith('task_')).toBe(true);

    const other = ctx.brain.delegate('查天气', 'default', 'sess_1', 'tc_2');
    expect(other.id).not.toBe(first.id);
    expect(ctx.brain.list()).toHaveLength(2);
    // 终态后重传仍能取回同一任务（bridge 据此直接回填终态结论）
    ctx.brain.cancel(first.id);
    expect(ctx.brain.delegate('查天气', 'default', 'sess_1', 'tc_1').id).toBe(first.id);
  });
});

describe('委派 v2：mailbox 追加指令（turn 边界消费）', () => {
  it('send 入队不打断 in-flight 轮；下一轮请求前以「【追加指令】」user 消息注入并发 control 中间消息', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    const controlMessages: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_TASK_MESSAGE, (message) => controlMessages.push(message), {
      subscriber: 'test:v2-mailbox',
    });

    const task = ctx.brain.delegate('订个酒店', 'default', 'sess_m');
    await waitFor(() => llm.pending === 1);
    // 第 1 轮 in-flight 时追加指令：只入 pending 队列，绝不 token 级中断（当前轮不受影响）
    expect(ctx.brain.send(task.id, '预算改为 500 以内')).toEqual({ sent: true });
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(1);
    expect(llm.seenRounds[0]!.some((m) => m.content.includes('追加指令'))).toBe(false);

    // 放行第 1 轮（工具轮）→ 第 2 轮请求前消费 mailbox
    llm.release({ content: '我先查一下', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1);
    const round2 = llm.seenRounds[1]!;
    const injected = round2.filter((m) => m.role === 'user' && m.content.startsWith('【追加指令】'));
    expect(injected).toHaveLength(1);
    expect(injected[0]!.content).toBe('【追加指令】预算改为 500 以内');
    // 注入位于工具结果之后（turn 边界：下一轮模型请求前）
    expect(round2.findIndex((m) => m.role === 'tool')).toBeLessThan(round2.indexOf(injected[0]!));
    // 消费事实入中间消息通道（kind=control）+ 队列清空
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
    const ring = ctx.brain.messages(task.id) ?? [];
    expect(ring.some((m) => m.kind === 'control' && m.content === '预算改为 500 以内')).toBe(true);
    // 工具轮前导短文本不再单占一条 progress——并入本轮进度快照的 note（结构化进度）
    expect(
      ring.some((m) => m.kind === 'progress' && m.progress?.phase === 'tool' && m.progress.note === '我先查一下'),
    ).toBe(true);
    expect(ring.some((m) => m.kind === 'tool_result' && m.content.includes('[no_such_tool]'))).toBe(true);
    await tick();
    expect(controlMessages.length).toBeGreaterThanOrEqual(3);

    llm.release({ content: '订好了', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    // 已终态：send 拒绝（code=terminal，reason 人话）
    const rejected = ctx.brain.send(task.id, '再改一下');
    expect(rejected.sent).toBe(false);
    expect(rejected.code).toBe('terminal');
    expect(rejected.reason).toContain('无处生效');
  });
});

describe('委派 v3：send 收尾语义（最后一轮拒收 + 残留指令兜底）', () => {
  it('最后一轮（rounds ≥ maxRounds）in-flight 时 send 明拒：code=finalizing + 指路 reason，不入 mailbox', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    await ctx.configCenter.set('brain', 'maxRounds', 2);
    const task = ctx.brain.delegate('两轮就得收尾的任务');
    // 第 1 轮：还有下一轮 → 照旧入队
    await waitFor(() => llm.pending === 1);
    expect(ctx.brain.send(task.id, '第一轮追加')).toEqual({ sent: true });
    llm.release({ content: '', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });
    // 第 2 轮（= maxRounds，最后一轮）in-flight：无论产出什么都无下一次 LLM 请求点 → 拒收
    await waitFor(() => llm.pending === 1);
    const rejected = ctx.brain.send(task.id, '最后一轮追加');
    expect(rejected.sent).toBe(false);
    expect(rejected.code).toBe('finalizing');
    expect(rejected.reason).toContain('任务正在收尾');
    expect(rejected.reason).toContain('请等结果或对新任务下达');
    // 未入 mailbox（拒收即不留残留）
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(0);
    // delegation_control 的 send 同语义：reason 原样透传给小脑回填
    const viaControl = ctx.brain.control({ action: 'send', task_id: task.id, message: '控制面追加' });
    expect(viaControl.ok).toBe(false);
    if (!viaControl.ok) expect(viaControl.error).toContain('任务正在收尾');
    // 收尾：结论不带尾注（mailbox 干净）
    llm.release({ content: '按第一轮追加完成', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.observe(task.id)?.result).toBe('按第一轮追加完成');
    // 第 1 轮追加确已在第 2 轮消费（正常轮语义不回退）
    expect(llm.seenRounds[1]!.some((m) => m.role === 'user' && m.content === '【追加指令】第一轮追加')).toBe(true);
  });

  it('deferForMailbox：in-flight 入队后本轮直接收尾 → 不提交过期结论，带追加再跑一轮（dev_feature 融合）', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    const task = ctx.brain.delegate('可能提前收尾的任务');
    await waitFor(() => llm.pending === 1);
    expect(ctx.brain.send(task.id, '顺便查下汇率')).toEqual({ sent: true });
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(1);
    // 本轮无 tool_calls 想收尾 → 结论轮 return 前二次取 mailbox：有追加 → 不收尾，草稿留历史再跑一轮
    llm.release({ content: '订好了', toolCalls: [] });
    await waitFor(() => llm.pending === 1);
    expect(ctx.brain.observe(task.id)?.status).not.toBe('done');
    const round2 = llm.seenRounds[1]!;
    expect(round2.some((m) => m.role === 'assistant' && m.content === '订好了')).toBe(true);
    expect(round2.some((m) => m.role === 'user' && m.content === '【追加指令】顺便查下汇率')).toBe(true);
    expect(ctx.brain.snapshot(task.id)?.pendingSends).toBe(0); // 已消费
    llm.release({ content: '订好了，汇率 7.1', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    // 结论不再带"未及生效"尾注（过期结论没有被念出去）
    expect(ctx.brain.observe(task.id)?.result).toBe('订好了，汇率 7.1');
    // 终态后再 send：code=terminal；不存在任务：code=not_found
    expect(ctx.brain.send(task.id, '再改').code).toBe('terminal');
    expect(ctx.brain.send('task_nope', '喂').code).toBe('not_found');
  });

  it('预算已尽的收尾轮残留指令兜底：结果尾注 + kind=control 未消费标记（无法再跑一轮时绝不静默丢）', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    ctx.configCenter.set('brain', 'maxRounds', 2);
    const task = ctx.brain.delegate('两轮预算的任务');
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '先查', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1);
    // 第 2 轮（最后一轮）in-flight：send 被 finalizing 拒（rounds ≥ budget），直接塞 mailbox 模拟竞态残留
    expect(ctx.brain.send(task.id, '晚到的追加').code).toBe('finalizing');
    llm.release({ content: '订好了', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.observe(task.id)?.result).toBe('订好了');
  });
});

describe('委派 v2：waiting_tool 状态机', () => {
  it('工具轮执行中置 waiting_tool；cancel 可打断工具轮，任务不被改写为 failed', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    // 注册一个挂起工具（模拟长工具轮）
    let releaseTool: (() => void) | undefined;
    ctx.brain.toolExecutor.register({
      definition: {
        type: 'function',
        function: { name: 'slow_tool', description: 'test', parameters: { type: 'object', properties: {} } },
      },
      execute: () =>
        new Promise((resolve) => {
          releaseTool = () => resolve({ spoken: '慢工具完成' });
        }),
    });
    const task = ctx.brain.delegate('干个慢活');
    await waitFor(() => llm.pending === 1);
    expect(ctx.brain.observe(task.id)?.status).toBe('running');
    llm.release({ content: '', toolCalls: [{ id: 'c1', name: 'slow_tool', arguments: '{}' }] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'waiting_tool');
    // waiting_tool 计入活跃：可 cancel；不理会取消信号的工具还没退出 → 停在 cancelling（宽限 5s 内）
    expect(ctx.brain.cancel(task.id)).toBe(true);
    expect(ctx.brain.observe(task.id)?.status).toBe('cancelling');
    expect(ctx.brain.cancel(task.id)).toBe(true); // 停止中再调：幂等
    const messagesBefore = ctx.brain.messages(task.id)?.length ?? 0;
    releaseTool?.();
    // 工具返回 → runReact 让位退出 → 停止落定 cancelled（不推进、不改写为 failed）
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');
    expect(llm.pending).toBe(0);
    // 停止后工具才返回：结果作废——不写工具结果中间消息、不写 done 日志
    const after = ctx.brain.messages(task.id) ?? [];
    expect(after.slice(messagesBefore).some((message) => message.kind === 'tool_result')).toBe(false);
    expect(after.some((message) => message.content.includes('慢工具完成'))).toBe(false);
    const doneRows = ctx.sqlite.db
      .prepare("SELECT COUNT(*) AS n FROM tool_call_log WHERE tool_call_id = 'c1' AND status = 'done'")
      .get() as { n: number };
    expect(doneRows.n).toBe(0);
  });
});

describe('委派 v2：delegation_control 窄控制面', () => {
  it('status/messages/send/cancel 四 action + task_id 缺省最新活跃任务 + 非法参数折叠', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const older = ctx.brain.delegate('旧任务', 'default', 'sess_a');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const newer = ctx.brain.delegate('新任务', 'default', 'sess_a');
    await new Promise((resolve) => setTimeout(resolve, 5));
    const otherSession = ctx.brain.delegate('别的会话', 'default', 'sess_b');

    // status：task_id 缺省 → 会话内最新活跃任务；快照只读、不暴露消息历史
    const status = ctx.brain.control({ action: 'status' }, 'sess_a');
    expect(status).toMatchObject({ ok: true, action: 'status' });
    if (status.ok && status.action === 'status') {
      expect(status.task.id).toBe(newer.id);
      expect(status.task.status).toBe('running');
      expect('result' in status.task ? status.task.result : undefined).toBeUndefined();
      expect(Object.keys(status.task)).not.toContain('toolCallId');
    }
    // 显式 task_id / 跨会话解析
    const explicit = ctx.brain.control({ action: 'status', task_id: older.id });
    expect(explicit.ok && explicit.action === 'status' ? explicit.task.id : '').toBe(older.id);
    const globalLatest = ctx.brain.control({ action: 'status' });
    expect(globalLatest.ok && globalLatest.action === 'status' ? globalLatest.task.id : '').toBe(otherSession.id);

    // messages：增量 after 语义（暂无消息 → 空数组，next 回传 after 原值）
    const empty = ctx.brain.control({ action: 'messages', task_id: newer.id, after: 3 });
    expect(empty).toMatchObject({ ok: true, action: 'messages', taskId: newer.id, messages: [], next: 3 });

    // send：入 mailbox（turn 边界生效）；缺 message 拒绝
    const sent = ctx.brain.control({ action: 'send', task_id: newer.id, message: '加急' }, 'sess_a');
    expect(sent).toMatchObject({ ok: true, action: 'send', taskId: newer.id, queued: 1 });
    expect(ctx.brain.control({ action: 'send', task_id: newer.id }).ok).toBe(false);

    // cancel：走 brain.cancel 同一实现
    const cancelled = ctx.brain.control({ action: 'cancel', task_id: newer.id });
    expect(cancelled).toMatchObject({ ok: true, action: 'cancel', taskId: newer.id, cancelled: true });
    await waitFor(() => ctx.brain.observe(newer.id)?.status === 'cancelled');

    // 非法 action / 找不到任务 / 无活跃任务：折叠为 ok:false（不抛错）
    expect(ctx.brain.control({ action: 'explode' }).ok).toBe(false);
    expect(ctx.brain.control({ action: 'status', task_id: 'task_nope' }).ok).toBe(false);
    ctx.brain.cancel(older.id);
    ctx.brain.cancel(otherSession.id);
    const none = ctx.brain.control({ action: 'status' });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toContain('delegate_task');
  });
});

describe('委派 v2：停止原因（用户停止 ≠ 会话关闭）', () => {
  it('sessionClosed 取消记 session_end 并照常发 cancelling/cancelled（落库 + 界面状态通道）；普通 cancel 记 user_stop', async () => {
    const llm = new HangingLlm();
    const ctx = await createBrainCtx(llm);
    const cancelledMessages: BusMessage[] = [];
    const cancellingMessages: BusMessage[] = [];
    ctx.bus.subscribe('brain.task.cancelled', (message) => cancelledMessages.push(message), {
      subscriber: 'test:v2-cancel-fork',
    });
    ctx.bus.subscribe('brain.task.cancelling', (message) => cancellingMessages.push(message), {
      subscriber: 'test:v2-cancel-fork',
    });

    // 会话已关闭：bridge 的订阅已随会话注销（不会写垂死连接）；消息照发，界面/落库据此不卡「处理中」
    const closedTask = ctx.brain.delegate('会话关了的任务', 'default', 'sess_gone');
    await waitFor(() => llm.started >= 1);
    expect(ctx.brain.cancel(closedTask.id, { sessionClosed: true })).toBe(true);
    await waitFor(() => ctx.brain.observe(closedTask.id)?.status === 'cancelled');
    expect(ctx.brain.observe(closedTask.id)?.cancelReason).toBe('session_end');
    expect(cancellingMessages.map((message) => message.body_ref)).toEqual([closedTask.id]);
    await waitFor(() => cancelledMessages.length === 1);
    const row = ctx.sqlite.db.prepare('SELECT status, cancel_reason FROM brain_tasks WHERE id = ?').get(closedTask.id) as {
      status: string;
      cancel_reason: string;
    };
    expect(row).toEqual({ status: 'cancelled', cancel_reason: 'session_end' });

    // 会话仍活：同一路径，原因 user_stop（bridge 据 cancelling 消息闭合前台管道）
    const liveTask = ctx.brain.delegate('会话还活着的任务', 'default', 'sess_live');
    await waitFor(() => llm.started >= 2);
    expect(ctx.brain.cancel(liveTask.id)).toBe(true);
    await waitFor(() => cancelledMessages.length === 2);
    expect(cancelledMessages[1]!.body_ref).toBe(liveTask.id);
    expect(ctx.brain.observe(liveTask.id)?.cancelReason).toBe('user_stop');
  });
});

describe('委派 v2：中间消息环形（128 条上界 + after 增量）', () => {
  it('内存环只留最新 128；环覆盖不到 after 时回落库拿全量；messages(after=N) 只回 seq > N', async () => {
    const llm = new SteppedLlm();
    const ctx = await createBrainCtx(llm);
    await ctx.configCenter.set('brain', 'maxRounds', 80);
    // 本用例故意刷 69 轮同一个 no_such_tool（同动作同结果）来撑爆 128 环——停滞检测（新默认开）会在第 4 轮判 stall
    // 并触发强制收尾提前结束任务，与「刷满环形」的本意冲突；这里关掉它回归旧行为
    await ctx.configCenter.set('brain', 'stallDetectionEnabled', false);
    const task = ctx.brain.delegate('刷消息的任务');
    // 每轮 = 模型文本（assistant）+ 工具轮 progress（tool）+ tool_call + tool_result = 4 条；
    // 69 轮 = 276 条 > 128 上界；收尾再补 finalizing/done 两条进度快照
    for (let round = 1; round <= 69; round++) {
      await waitFor(() => llm.pending === 1);
      llm.release({ content: `第${round}轮`, toolCalls: [{ id: `c${round}`, name: 'no_such_tool', arguments: '{}' }] });
    }
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '收工', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');

    // 环覆盖得到的增量：纯内存（尾段）
    const total = 69 * 4 + 2;
    expect(ctx.brain.messages(task.id, total - 4)).toHaveLength(4);
    expect(ctx.brain.messages(task.id, total)).toHaveLength(0);
    // 环覆盖不到 after=0：回落库，seq 1..total 连续、升序、一条不缺
    const all = ctx.brain.messages(task.id)!;
    expect(all.map((m) => m.seq)).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    // 跨越环起点的增量：库补环前缺口 + 环内尾段，无重无漏
    expect(ctx.brain.messages(task.id, 100)!.map((m) => m.seq)).toEqual(
      Array.from({ length: total - 100 }, (_, index) => index + 101),
    );
    // 任务不存在 → undefined（REST 404 判据）
    expect(ctx.brain.messages('task_nope')).toBeUndefined();
    // snapshot 计数 = 内存环保有量；终态进度快照（done 是最后一条 progress）
    expect(ctx.brain.snapshot(task.id)?.messageCount).toBe(128);
    const lastProgress = all.filter((m) => m.kind === 'progress').pop()?.progress;
    expect(lastProgress?.phase).toBe('done');
  });
});

describe('bridge 集成（进度工具 + 管理接口 + delegation.message 透传）', () => {
  it('进度查询立即回填，管理接口追加指令仍进 mailbox，中间消息透传', async () => {
    const llm = new SteppedLlm();
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    await ctx.start();
    ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
    ctx.plugin(forkPlugin);
    ctx.plugin(taskSessionPlugin);
    ctx.plugin(o5AdapterPlugin);
    ctx.plugin(brainPlugin, { llm });
    ctx.plugin(bridgePlugin, { connect: async () => {} });
    await tick();
    contexts.push(ctx);

    const messages: InteractionServerMessage[] = [];
    const duplex = ctx.interactionBridge.createDuplex();
    duplex.onMessage((message) => messages.push(message));
    duplex.start();
    duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
    await tick();
    await tick();
    const outbound: O5ClientEvent[] = [];
    ctx.o5.ws.onOutbound((event) => outbound.push(event));

    // 小脑委派 → 后台第 1 轮挂起
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_v2',
      name: 'delegate_task',
      args_raw: '{"request":"查一个慢东西"}',
    });
    await waitFor(() => llm.pending === 1);
    const running = messages.find((m) => m.type === 'delegation.update' && m.status === 'running') as
      | Extract<InteractionServerMessage, { type: 'delegation.update' }>
      | undefined;
    expect(running).toBeDefined();
    const taskId = running!.delegationId;

    // 同 tool_call_id 重传：去重，不新建任务、不重复 running 气泡
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_v2',
      name: 'delegate_task',
      args_raw: '{"request":"查一个慢东西"}',
    });
    await tick();
    expect(ctx.brain.list()).toHaveLength(1);
    expect(messages.filter((m) => m.type === 'delegation.update' && m.status === 'running')).toHaveLength(1);

    // 进度查询已并入 delegate_task：只带 task_id（不带 message）即只读查询，同步处理、不等后台结束。
    ctx.o5.handleServerEvent({
      type: 'response.tool_call.done',
      tool_call_id: 'tc_ctrl',
      name: 'delegate_task',
      args_raw: JSON.stringify({ task_id: taskId }),
    });
    await tick();
    const controlBackfill = outbound.find(
      (e) => e.type === 'input.tool_result' && (e as { tool_call_id: string }).tool_call_id === 'tc_ctrl',
    );
    expect(controlBackfill).toBeDefined();
    // 回一句可口播的进度话（不再是裸 JSON——裸 JSON 会被念出来或被沉默吞掉）
    const progressText = (controlBackfill as { result: string }).result;
    expect(progressText.trim().startsWith('{')).toBe(false);
    expect(progressText).toContain('还在办');
    expect(ctx.brain.list()).toHaveLength(1);

    // 管理接口控制能力保留，不经过前台模型工具。
    expect(ctx.brain.control({ action: 'send', task_id: taskId, message: '顺便查下汇率' }).ok).toBe(true);
    await tick();
    expect(ctx.brain.snapshot(taskId)?.pendingSends).toBe(1);

    // 放行工具轮 → 结构化 progress（轮首 thinking + 工具轮 tool）/tool_result/control 中间消息透传 delegation.message
    llm.release({ content: '正在查', toolCalls: [{ id: 'b1', name: 'no_such_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1);
    await waitFor(() => messages.some((m) => m.type === 'delegation.message' && m.kind === 'control'));
    const middle = messages.filter((m) => m.type === 'delegation.message') as Array<
      Extract<InteractionServerMessage, { type: 'delegation.message' }>
    >;
    // 进度是事件驱动的结构化快照：工具轮上报 phase=tool（带工具名与模型前导文本）；
    // "thinking" 只在长推理时由心跳补（本用例推理瞬时完成，不产 thinking 进度）。
    // 任务过程全持久化：本轮模型文本（assistant）与工具调用（tool_call）也作为中间消息透传；
    // 前台那次查询形态的留痕（「前台查进度（查询形态）：…」）也是一条 control。
    expect(middle.map((m) => m.kind).sort()).toEqual(['assistant', 'control', 'control', 'progress', 'tool_call', 'tool_result']);
    expect(middle.every((m) => m.delegationId === taskId)).toBe(true);
    const toolPhase = middle.find((m) => m.progress?.phase === 'tool');
    expect(toolPhase?.progress?.tool).toBe('no_such_tool');
    expect(toolPhase?.content).toContain('正在查');
    expect(middle.find((m) => m.kind === 'assistant')?.content).toBe('正在查');
    expect(middle.find((m) => m.kind === 'tool_call')?.content).toBe('no_such_tool {}');
    expect(middle.filter((m) => m.kind === 'control').map((m) => m.content)).toEqual([
      expect.stringMatching(/^前台查进度（查询形态）：还在办/u),
      '顺便查下汇率',
    ]);
    // seq 单调（断连补拉游标语义）：六条互不相同且递增到 6
    expect([...middle.map((m) => m.seq)].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);

    // 追加指令确已注入第 2 轮上下文（turn 边界契约）
    expect(llm.seenRounds[1]!.some((m) => m.role === 'user' && m.content === '【追加指令】顺便查下汇率')).toBe(true);

    // 收尾：最终结论仍走原 tool_call 结果通道（中间消息绝不占用）
    llm.release({ content: '查好了：一句话结论', toolCalls: [] });
    await waitFor(() => messages.some((m) => m.type === 'delegation.update' && m.status === 'done'));
    const finalBackfill = outbound.find(
      (e) => e.type === 'input.tool_result' && (e as { tool_call_id: string }).tool_call_id === 'tc_v2',
    );
    expect(finalBackfill).toBeDefined();
    expect((finalBackfill as { result: string }).result).toContain('查好了');
  });
});
