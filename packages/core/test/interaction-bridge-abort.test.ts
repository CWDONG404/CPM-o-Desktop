/**
 * 打断中止线 · 前台管道台账（interaction-bridge）单测：
 * - 模型放弃已在执行的委派调用（wire done 错误帧 / response.tool_call.abort）：管道记 aborted，之后的结论回填
 *   被丢弃并记 bridge.backfill_dropped；任务不被自动取消，结果只进界面 + delegation.update「前台已不再等待」；
 * - interaction.cancelOnAbort=true：全部委派调用被放弃即停止任务（cancelReason=model_abort）；
 * - 参数流未闭合就放弃：墓碑挡住迟到的 done，不执行；
 * - 前台工具回填去重：重复下发的 done 只执行一次、只回填一次；web_search 被放弃时在途 fetch 被中断；
 * - 停止回填规则：口头取消只让最新管道出声（带任务简称的确认），其余管道【忽略】；失败同样只让最新管道出声；
 * - 会话结束：开放的前台调用闭合为 session_gone，迟到结果不再回填。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import { WebSearchChain } from '../src/plugins/brain/web-search';
import type { LlmChatResponse, LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 手动放行的 LLM：每次 chat 挂起，release(response) 放行最早一次；abort 时 reject。 */
class GatedLlm implements LlmClient {
  private readonly waiters: Array<{ resolve: (value: LlmChatResponse) => void }> = [];
  chat(_messages: unknown, _tools?: unknown, signal?: AbortSignal): Promise<LlmChatResponse> {
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve });
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    });
  }
  get pending(): number {
    return this.waiters.length;
  }
  release(response: LlmChatResponse): void {
    this.waiters.shift()?.resolve(response);
  }
}

interface Harness {
  ctx: Context;
  messages: InteractionServerMessage[];
  outbound: O5ClientEvent[];
  duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
  results: () => Array<{ id: string; text: string }>;
}

async function createHarness(options: { llm: LlmClient; webSearch?: WebSearchChain; cancelOnAbort?: boolean }): Promise<Harness> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime');
  ctx.plugin(metricsPlugin);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: options.llm, ...(options.webSearch !== undefined ? { webSearch: options.webSearch } : {}) });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  if (options.cancelOnAbort === true) ctx.configCenter.set('interaction', 'cancelOnAbort', true);
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  const outbound: O5ClientEvent[] = [];
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
  const results = (): Array<{ id: string; text: string }> =>
    outbound
      .filter((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result')
      .map((event) => ({ id: event.tool_call_id, text: event.result }));
  return { ctx, messages, outbound, duplex, results };
}

/** 经 wire 编解码注入一帧真机形状（覆盖 codec → adapter 台账 → bridge 全路径）。 */
function wire(h: Harness, frame: Record<string, unknown>): void {
  h.ctx.o5.ws.dispatch(frame);
}

function delegateCall(h: Harness, id: string, message: string): void {
  wire(h, { type: 'response.tool_call.done', tool_call_id: id, call: { name: 'delegate_task', arguments: { message } } });
}

function updates(h: Harness): Array<Extract<InteractionServerMessage, { type: 'delegation.update' }>> {
  return h.messages.filter((m): m is Extract<InteractionServerMessage, { type: 'delegation.update' }> => m.type === 'delegation.update');
}

function droppedNotes(h: Harness): Array<Record<string, unknown>> {
  const rows = h.ctx.sqlite.db
    .prepare("SELECT event_json FROM wire_events WHERE event_type = 'bridge.backfill_dropped' ORDER BY id")
    .all() as Array<{ event_json: string }>;
  return rows.map((row) => JSON.parse(row.event_json) as Record<string, unknown>);
}

describe('前台管道台账：模型放弃（tool_call.abort）', () => {
  it('放弃执行中的委派：此后绝不回填（记 backfill_dropped），任务照跑、结果只进界面', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    delegateCall(h, 'tc_000001', '查一下明天北京的天气');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    // 真机形态之一：协议 §4.4 abort 帧（已检出完整调用之后 = 取消请求）
    wire(h, { type: 'response.tool_call.abort', tool_call_id: 'tc_000001', unit_index: 5 });
    await tick();
    // 不自动取消：任务仍在跑；界面收到「前台已不再等待此结果」
    expect(h.ctx.brain.observe(taskId)?.status).toBe('running');
    expect(h.ctx.brain.observe(taskId)?.frontDetached).toBe(true);
    expect(updates(h).at(-1)).toMatchObject({ status: 'running', frontDetached: true, summary: '前台已不再等待此结果' });
    // wire 台账记了归一后的 aborted 事件（此前 done 错误帧连台账都不记）
    const aborted = h.ctx.sqlite.db
      .prepare("SELECT COUNT(*) AS n FROM wire_events WHERE event_type = 'response.tool_call.aborted'")
      .get() as { n: number };
    expect(aborted.n).toBe(1);
    // 任务完成：结论只进界面，不回填已放弃的管道
    llm.release({ content: '明天北京晴。', toolCalls: [] });
    await waitFor(() => updates(h).some((update) => update.status === 'done'));
    expect(h.results()).toHaveLength(0);
    expect(droppedNotes(h)).toContainEqual(expect.objectContaining({ toolCallId: 'tc_000001', reason: 'aborted' }));
    const row = h.ctx.sqlite.db.prepare("SELECT status, close_kind FROM tool_call_log WHERE tool_call_id = 'tc_000001'").get() as {
      status: string;
      close_kind: string | null;
    };
    // 模型放弃：送达方式 aborted（训练导出只写 abort_trigger、不落回填段），之后的结论也不改写它
    expect(row).toEqual({ status: 'aborted', close_kind: 'aborted' });
  });

  it('前台重新挂上管道：frontDetached 复位，状态推送显式带 false', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    const events: Array<boolean | undefined> = [];
    const unsubscribe = h.ctx.brain.onTaskStatus((event) => events.push(event.frontDetached));
    delegateCall(h, 'tc_000001', '查一下明天北京的天气');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    wire(h, { type: 'response.tool_call.abort', tool_call_id: 'tc_000001' });
    await tick();
    expect(h.ctx.brain.observe(taskId)?.frontDetached).toBe(true);
    delegateCall(h, 'tc_000002', '那后天呢'); // 活任务还在跑 → 追加为新管道
    await tick();
    expect(h.ctx.brain.observe(taskId)?.frontDetached).toBe(false);
    expect(events).toContain(true);
    expect(events.at(-1)).toBe(false);
    unsubscribe();
    // 收尾：在途那一轮的结论因新追加作废重算（deferForMailbox），第二轮给出结论；
    // 新管道拿到结论，被放弃的旧管道依旧不回填
    llm.release({ content: '明天北京晴。', toolCalls: [] });
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '后天北京多云。', toolCalls: [] });
    await waitFor(() => h.results().length === 1);
    expect(h.results()[0]!.id).toBe('tc_000002');
  });

  it('cancelOnAbort=true：全部委派调用被放弃即停止任务（model_abort）', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm, cancelOnAbort: true });
    delegateCall(h, 'tc_000001', '帮我订一张机票');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    wire(h, { type: 'response.tool_call.abort', tool_call_id: 'tc_000001' });
    await waitFor(() => h.ctx.brain.observe(taskId)?.status === 'cancelled');
    expect(h.ctx.brain.observe(taskId)?.cancelReason).toBe('model_abort');
    expect(updates(h).map((update) => update.status)).toEqual(['running', 'cancelling', 'cancelled']);
    expect(h.results()).toHaveLength(0); // 被放弃的管道仍然不回填
  });

  it('参数流未闭合就放弃（done 错误帧）：不执行；迟到的同 id done 被墓碑挡住', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    wire(h, { type: 'response.tool_call.delta', tool_call_id: 'tc_000002', steps: [{ kind: 'text', text: '<function name="delegate_task">' }] });
    wire(h, { type: 'response.tool_call.done', tool_call_id: 'tc_000002', error: 'aborted' });
    delegateCall(h, 'tc_000002', '迟到的同一个调用');
    await tick();
    expect(llm.pending).toBe(0);
    expect(h.ctx.brain.list()).toHaveLength(0);
    const row = h.ctx.sqlite.db.prepare("SELECT name, status FROM tool_call_log WHERE tool_call_id = 'tc_000002'").get() as {
      name: string;
      status: string;
    };
    expect(row).toEqual({ name: 'delegate_task', status: 'aborted' });
  });
});

describe('前台工具回填去重与取消', () => {
  it('同一 id 重复下发：只执行一次、只回填一次；web_search 被放弃时在途 fetch 被中断且不回填', async () => {
    let aborts = 0;
    let calls = 0;
    const chain = new WebSearchChain({
      provider: () => 'anysearch_free',
      tavilyApiKey: () => undefined,
      tavilyEndpoint: () => 'https://tavily.test',
      serperApiKey: () => undefined,
      braveApiKey: () => undefined,
      fetchImpl: ((_url: unknown, init?: RequestInit) => {
        calls += 1;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborts += 1;
            reject(new Error('aborted'));
          });
        });
      }) as typeof fetch,
    });
    const h = await createHarness({ llm: new GatedLlm(), webSearch: chain });
    const search = { type: 'response.tool_call.done', tool_call_id: 'tc_000003', call: { name: 'web_search', arguments: { query: '北京天气', maxResults: 3 } } };
    wire(h, search);
    wire(h, search); // 链路重发同一调用
    await waitFor(() => calls === 1);
    await tick();
    expect(calls).toBe(1);
    wire(h, { type: 'response.tool_call.abort', tool_call_id: 'tc_000003' });
    await waitFor(() => aborts === 1);
    await tick();
    await tick();
    expect(h.results()).toHaveLength(0);
  });

  it('前台直调工具不挂「最新任务」：活任务在跑时 calculate/web_search 记为会话级', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    delegateCall(h, 'tc_000001', '后台慢慢做的事');
    await waitFor(() => llm.pending === 1);
    wire(h, { type: 'response.tool_call.done', tool_call_id: 'tc_000004', call: { name: 'show_card', arguments: { card: { type: 'hint', title: '提示', body: '内容' } } } });
    await tick();
    const card = h.messages.find((m) => m.type === 'delegation.card') as Extract<InteractionServerMessage, { type: 'delegation.card' }> | undefined;
    if (card !== undefined) expect(card.delegationId).toBeUndefined();
    expect(h.results().filter((result) => result.id === 'tc_000004')).toHaveLength(1);
  });
});

describe('停止回填规则：只让最新管道出声', () => {
  it('口头取消（reason=voice）：最新管道回带任务简称的确认，旧管道回【忽略】，每个调用恰好闭合一次', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    delegateCall(h, 'tc_000001', '帮我查一下明天北京的天气');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    // 判定模型不可用 → 轻量规则兜底认出取消类短句：这次调用挂成最新管道并口头取消（reason=voice）
    delegateCall(h, 'tc_000002', '算了，不用查了');
    await waitFor(() => h.results().length === 2);
    expect(h.ctx.brain.observe(taskId)?.cancelReason).toBe('voice');
    const byId = Object.fromEntries(h.results().map((result) => [result.id, result.text]));
    expect(byId.tc_000001).toBe('【忽略】');
    expect(byId.tc_000002).toContain('好，「查一下明天北京的天气」已经停了。');
    await waitFor(() => h.ctx.brain.observe(taskId)?.status === 'cancelled');
    await tick();
    expect(h.results()).toHaveLength(2); // 落定时不再重复回填
    expect(updates(h).find((update) => update.status === 'cancelling')).toMatchObject({ cancelReason: 'voice' });
  });

  it('任务失败：最新管道回可口播的失败说明，旧管道【忽略】', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    h.ctx.configCenter.set('brain', 'maxRounds', 2); // 两轮都只调工具 → 超轮数失败
    h.ctx.configCenter.set('brain', 'forceFinishOnBudgetExhausted', false); // 回退「撞顶直接失败」旧语义（新默认会多跑一轮强制收尾）
    delegateCall(h, 'tc_000001', '先查 A');
    await waitFor(() => llm.pending === 1);
    delegateCall(h, 'tc_000002', '再查 B');
    await tick();
    llm.release({ content: '', toolCalls: [{ id: 'x1', name: 'nonexistent_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '', toolCalls: [{ id: 'x2', name: 'nonexistent_tool', arguments: '{}' }] });
    await waitFor(() => h.results().length === 2, 3_000);
    const byId = Object.fromEntries(h.results().map((result) => [result.id, result.text]));
    expect(byId.tc_000001).toBe('【忽略】');
    expect(byId.tc_000002).toContain('任务执行失败：');
    expect(byId.tc_000002).not.toMatch(/max rounds|maxRounds/);
  });

  it('destroy：仍开放的管道恰好闭合一次（最新回「后台任务已取消。」，其余【忽略】）', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    delegateCall(h, 'tc_000001', '查 A');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    delegateCall(h, 'tc_000002', '顺便查 B');
    await tick();
    expect(h.ctx.brain.destroy(taskId)).toBe(true);
    await waitFor(() => h.results().length === 2);
    const byId = Object.fromEntries(h.results().map((result) => [result.id, result.text]));
    expect(byId).toEqual({ tc_000001: '【忽略】', tc_000002: '后台任务已取消。' });
    expect(updates(h).at(-1)?.status).toBe('cancelled');
  });

  it('会话结束：开放的前台调用闭合为 session_gone，迟到结果不回填', async () => {
    const llm = new GatedLlm();
    const h = await createHarness({ llm });
    delegateCall(h, 'tc_000001', '一件慢事');
    await waitFor(() => llm.pending === 1);
    const taskId = updates(h)[0]!.delegationId;
    h.duplex.stop();
    await waitFor(() => h.ctx.brain.observe(taskId)?.status === 'cancelled');
    expect(h.ctx.brain.observe(taskId)?.cancelReason).toBe('session_end');
    expect(h.results()).toHaveLength(0);
    const row = h.ctx.sqlite.db.prepare("SELECT status, close_kind FROM tool_call_log WHERE tool_call_id = 'tc_000001'").get() as {
      status: string;
      close_kind: string | null;
    };
    expect(row).toEqual({ status: 'cancelled', close_kind: 'session_gone' });
  });
});
