/**
 * 任务过程全持久化（brain_task_events）：
 * - 每条中间消息落库（thinking / assistant / tool_call / progress / tool_result），库内 ≤8KB、内存环仍 2000 字；
 * - 推理内容只落库/展示：不回灌对话历史；前台进度查询过滤 thinking；
 * - 重启：messages 从库回放、最新消息/进度恢复、seq 续号，被收口任务补 failed 进度；
 * - 200 条回灌之外的历史任务：getTask / snapshot / messages 回落库，listPage 翻页翻得到。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { createBrainGateway, TASK_RESTART_INTERRUPTED_NOTICE } from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** 逐轮放行的脚本化 LLM（记录每轮收到的上下文）。 */
class SteppedLlm implements LlmClient {
  readonly seenRounds: LlmMessage[][] = [];
  private readonly gates: Array<(response: LlmChatResponse) => void> = [];
  chat(messages: LlmMessage[], _tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    this.seenRounds.push(messages.map((message) => ({ ...message })));
    return new Promise((resolve) => this.gates.push(resolve));
  }
  release(response: LlmChatResponse): void {
    const gate = this.gates.shift();
    if (!gate) throw new Error('no pending llm round');
    gate(response);
  }
  get pending(): number {
    return this.gates.length;
  }
}

async function boot(llm: LlmClient, dbPath: string = MEMORY_DB): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbPath });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-task-events-'));
  tmpDirs.push(dir);
  return path.join(dir, 'h.db');
}

interface EventRow {
  seq: number;
  kind: string;
  role: string;
  content: string;
  session_id: string | null;
  payload_json: string | null;
}

function eventRows(ctx: Context, taskId: string): EventRow[] {
  return ctx.sqlite.db
    .prepare('SELECT seq, kind, role, content, session_id, payload_json FROM brain_task_events WHERE task_id = ? ORDER BY seq')
    .all(taskId) as EventRow[];
}

describe('任务事件落库', () => {
  it('一轮工具 + 收尾：thinking/assistant/progress/tool_call/tool_result 逐条落库，推理内容不回灌历史', async () => {
    const llm = new SteppedLlm();
    const ctx = await boot(llm);
    const task = ctx.brain.delegate('查一下天气', 'default', 'sess_e1');
    await waitFor(() => llm.pending === 1);
    llm.release({
      content: '我先查一下',
      reasoning: '用户要天气，先调工具',
      toolCalls: [{ id: 'call_a', name: 'no_such_tool', arguments: '{"city":"北京"}' }],
    });
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '北京晴', reasoning: '工具没结果，如实说', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');

    const rows = eventRows(ctx, task.id);
    expect(rows.map((row) => row.kind)).toEqual([
      'thinking',
      'assistant',
      'progress',
      'tool_call',
      'tool_result',
      'thinking',
      'progress',
      'progress',
    ]);
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows.every((row) => row.session_id === 'sess_e1')).toBe(true);
    expect(rows[0]!.content).toBe('用户要天气，先调工具');
    expect(rows[1]).toMatchObject({ role: 'assistant', content: '我先查一下' });
    expect(rows[3]!.content).toBe('no_such_tool {"city":"北京"}');
    expect(JSON.parse(rows[3]!.payload_json!)).toEqual({ tool: { name: 'no_such_tool', callId: 'call_a' } });
    expect(JSON.parse(rows[7]!.payload_json!).progress.phase).toBe('done');
    // 最终结论不记 assistant（在任务 result）；推理内容不进第 2 轮上下文
    expect(rows.filter((row) => row.kind === 'assistant').map((row) => row.content)).toEqual(['我先查一下']);
    expect(JSON.stringify(llm.seenRounds[1])).not.toContain('用户要天气');
    // 会话维度回放：行 id 升序，带 taskId/sessionId
    const bySession = ctx.brain.events.listBySession('sess_e1');
    expect(bySession.map((item) => item.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(bySession[3]).toMatchObject({ taskId: task.id, sessionId: 'sess_e1', kind: 'tool_call', tool: { name: 'no_such_tool' } });
    expect(ctx.brain.events.listBySession('sess_e1', bySession[5]!.id).map((item) => item.seq)).toEqual([7, 8]);
  });

  it('同轮并行批次：每个调用都在执行前落一条 tool_call；停止后排队的调用不落痕、不执行', async () => {
    const llm = new SteppedLlm();
    const ctx = await boot(llm);
    // 名额 1：批内三个调用依次开跑；第一个挂到取消闸，后两个在排队
    ctx.configCenter.set('brain', 'parallelSafeTools', ['slow_a', 'slow_b', 'slow_c']);
    ctx.configCenter.set('brain', 'maxParallelTools', 1);
    const executed: string[] = [];
    for (const name of ['slow_a', 'slow_b', 'slow_c']) {
      ctx.brain.toolExecutor.register({
        definition: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } },
        execute: (_args, context) => {
          executed.push(name);
          return new Promise((resolve) => {
            context.signal?.addEventListener('abort', () => resolve({ spoken: `${name} 已中断` }), { once: true });
          });
        },
      });
    }
    const task = ctx.brain.delegate('三件事一起做', 'default', 'sess_batch');
    await waitFor(() => llm.pending === 1);
    llm.release({
      content: '',
      toolCalls: [
        { id: 'call_a', name: 'slow_a', arguments: '{}' },
        { id: 'call_b', name: 'slow_b', arguments: '{}' },
        { id: 'call_c', name: 'slow_c', arguments: '{}' },
      ],
    });
    await waitFor(() => executed.length === 1);
    expect(ctx.brain.cancel(task.id, { reason: 'user_stop' })).toBe(true);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const toolCalls = eventRows(ctx, task.id).filter((row) => row.kind === 'tool_call');
    expect(toolCalls.map((row) => row.content)).toEqual(['slow_a {}']);
    expect(executed).toEqual(['slow_a']);
    // 被停下的那个调用结果作废：不出 tool_result
    expect(eventRows(ctx, task.id).filter((row) => row.kind === 'tool_result')).toEqual([]);
  });

  it('同轮并行批次（不停止）：批内每个调用各一条 tool_call + tool_result', async () => {
    const llm = new SteppedLlm();
    const ctx = await boot(llm);
    ctx.configCenter.set('brain', 'parallelSafeTools', ['quick_a', 'quick_b']);
    for (const name of ['quick_a', 'quick_b']) {
      ctx.brain.toolExecutor.register({
        definition: { type: 'function', function: { name, parameters: { type: 'object', properties: {} } } },
        execute: async () => ({ spoken: `${name} ok` }),
      });
    }
    const task = ctx.brain.delegate('两件事一起做', 'default', 'sess_batch2');
    await waitFor(() => llm.pending === 1);
    llm.release({
      content: '',
      toolCalls: [
        { id: 'call_a', name: 'quick_a', arguments: '{"x":1}' },
        { id: 'call_b', name: 'quick_b', arguments: '{"y":2}' },
      ],
    });
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '都好了', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    const rows = eventRows(ctx, task.id);
    expect(rows.filter((row) => row.kind === 'tool_call').map((row) => row.content).sort()).toEqual(['quick_a {"x":1}', 'quick_b {"y":2}']);
    expect(rows.filter((row) => row.kind === 'tool_result')).toHaveLength(2);
  });

  it('内容上限：库内 ≤8KB 全文，内存环 / messages(after) 仍截 2000 字', async () => {
    const llm = new SteppedLlm();
    const ctx = await boot(llm);
    const task = ctx.brain.delegate('长推理');
    await waitFor(() => llm.pending === 1);
    const longThought = '想'.repeat(5_000); // 15000 字节
    llm.release({ content: '结论', reasoning: longThought, toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    const stored = eventRows(ctx, task.id).find((row) => row.kind === 'thinking')!;
    expect(Buffer.byteLength(stored.content, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(stored.content.length).toBeGreaterThan(2_000);
    const live = ctx.brain.messages(task.id)!.find((message) => message.kind === 'thinking')!;
    expect(live.content.length).toBe(2_000);
  });

  it('前台进度查询：messages 形态过滤 thinking，next 仍越过它们', async () => {
    const llm = new SteppedLlm();
    const ctx = await boot(llm);
    const task = ctx.brain.delegate('慢任务', 'default', 'sess_q');
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '', reasoning: '内部推理', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1);
    const outcome = ctx.brain.queryProgress({ task_id: task.id, after: 0 }, 'sess_q');
    expect(outcome.ok).toBe(true);
    if (!outcome.ok || outcome.action !== 'messages') throw new Error('expected messages');
    expect(outcome.messages.map((message) => message.kind)).not.toContain('thinking');
    expect(outcome.messages.length).toBeGreaterThan(0);
    expect(outcome.next).toBe(ctx.brain.messages(task.id)!.at(-1)!.seq);
    llm.release({ content: '好了', toolCalls: [] });
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
  });
});

describe('重启回放与续号', () => {
  it('重启后 messages 从库回放、最新消息/进度恢复；被收口任务补 failed 进度且 seq 续号', async () => {
    const dbFile = tempDb();
    const llm = new SteppedLlm();
    const first = await boot(llm, dbFile);
    const done = first.brain.delegate('已完成的任务', 'default', 'sess_r');
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '完成', toolCalls: [] });
    await waitFor(() => first.brain.observe(done.id)?.status === 'done');
    const running = first.brain.delegate('跑到一半的任务', 'default', 'sess_r');
    await waitFor(() => llm.pending === 1);
    llm.release({ content: '先查', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] });
    await waitFor(() => llm.pending === 1); // 第 2 轮挂起：进程「被杀」
    const before = first.brain.messages(running.id)!;
    const doneMessages = first.brain.messages(done.id)!;
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot(new SteppedLlm(), dbFile);
    // 已完成任务：全量回放与重启前一致，最新消息/进度恢复
    expect(second.brain.messages(done.id)).toEqual(doneMessages);
    expect(second.brain.latestMessage(done.id)?.seq).toBe(doneMessages.at(-1)!.seq);
    expect(second.brain.latestProgress(done.id)?.phase).toBe('done');
    // 被收口任务：重启前的过程 + 一条 failed 进度（seq 续号）
    const replay = second.brain.messages(running.id)!;
    expect(replay.slice(0, before.length)).toEqual(before);
    const tail = replay.at(-1)!;
    expect(tail).toMatchObject({ seq: before.at(-1)!.seq + 1, kind: 'progress' });
    expect(tail.progress).toMatchObject({ phase: 'failed', note: TASK_RESTART_INTERRUPTED_NOTICE });
    expect(second.brain.latestProgress(running.id)?.phase).toBe('failed');
    expect(second.brain.messages(running.id, tail.seq)).toEqual([]);
    // 任务页视图：最新消息即那条 failed 进度
    const view = createBrainGateway(second.brain).list().find((item) => item.id === running.id);
    expect(view).toMatchObject({ status: 'failed', lastMessageKind: 'progress', lastProgress: { phase: 'failed' } });
  });
});

describe('200 条回灌之外的历史任务', () => {
  it('getTask / snapshot / messages 回落库；listPage 按 createdAt 新→旧翻页翻得到', async () => {
    const dbFile = tempDb();
    const first = await boot(new SteppedLlm(), dbFile);
    const insertTask = first.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES (?, 'sess_old', ?, 'default', 'done', 1, ?, NULL, ?, ?)`,
    );
    // 最老的一条带过程事件；再塞 205 条更新的任务把它挤出启动回灌窗口
    insertTask.run('task_ancient', '远古任务', '远古结论', 1_000, 1_100);
    first.sqlite.db
      .prepare(
        `INSERT INTO brain_task_events (task_id, seq, session_id, ts, iteration, role, kind, content, payload_json)
         VALUES ('task_ancient', 1, 'sess_old', 1050, 1, 'tool', 'tool_result', '[web_search] 结果', NULL),
                ('task_ancient', 2, 'sess_old', 1090, 1, 'assistant', 'progress', '已完成',
                 '{"progress":{"round":1,"maxRounds":100,"phase":"done","elapsedMs":90,"ts":1090}}')`,
      )
      .run();
    for (let index = 0; index < 205; index++) {
      insertTask.run(`task_n${String(index).padStart(3, '0')}`, `任务${index}`, '结论', 10_000 + index, 10_000 + index);
    }
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const second = await boot(new SteppedLlm(), dbFile);
    const gateway = createBrainGateway(second.brain);
    expect(second.brain.observe('task_ancient')).toBeUndefined(); // 不在内存
    expect(gateway.list().some((item) => item.id === 'task_ancient')).toBe(false); // 默认返回不变
    expect(gateway.getTask('task_ancient')).toMatchObject({
      id: 'task_ancient',
      status: 'done',
      result: '远古结论',
      sessionId: 'sess_old',
      lastMessageKind: 'progress',
      lastProgress: { phase: 'done' },
      pendingSends: 0,
      openPipes: 0,
    });
    expect(gateway.getTask('task_nope')).toBeUndefined();
    expect(second.brain.snapshot('task_ancient')).toMatchObject({ status: 'done', messageCount: 2, progress: { phase: 'done' } });
    expect(second.brain.messages('task_ancient')!.map((message) => message.seq)).toEqual([1, 2]);
    expect(second.brain.messages('task_ancient', 1)!.map((message) => message.kind)).toEqual(['progress']);
    expect(second.brain.messages('task_nope')).toBeUndefined();

    // 翻页：第一页 100 条最新的；游标翻到底能拿到 task_ancient
    const page1 = gateway.listPage({ limit: 100 });
    expect(page1).toHaveLength(100);
    expect(page1[0]!.id).toBe('task_n204');
    const seen = new Set(page1.map((item) => item.id));
    let cursor = page1.at(-1)!;
    for (;;) {
      const page = gateway.listPage({ before: cursor.createdAt, beforeId: cursor.id, limit: 100 });
      if (page.length === 0) break;
      for (const item of page) {
        expect(seen.has(item.id)).toBe(false); // 不重
        seen.add(item.id);
      }
      cursor = page.at(-1)!;
    }
    expect(seen.size).toBe(206); // 不漏
    expect(cursor.id).toBe('task_ancient');
    expect(cursor.lastProgress?.phase).toBe('done');
  });

  it('同一毫秒建的任务：beforeId 游标不丢不重', async () => {
    const ctx = await boot(new SteppedLlm());
    const insertTask = ctx.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES (?, NULL, 'r', 'default', 'done', 1, NULL, NULL, 5000, 5000)`,
    );
    for (const id of ['task_a', 'task_b', 'task_c']) insertTask.run(id);
    const gateway = createBrainGateway(ctx.brain);
    const first = gateway.listPage({ limit: 2 });
    expect(first.map((item) => item.id)).toEqual(['task_c', 'task_b']);
    const rest = gateway.listPage({ before: 5_000, beforeId: 'task_b', limit: 2 });
    expect(rest.map((item) => item.id)).toEqual(['task_a']);
  });
});
