/**
 * 终态任务的内存淘汰（BrainCenter.evictTerminalTasks / task-eviction.ts）：
 * - 大量终态任务后内存台账有界（自动淘汰按滞回触发；任务表、消息环、续号、进度、状态签名、提炼防抖、重传去重索引一起清）；
 * - 被淘汰的任务照样从库里读得到：getTask / snapshot / messages / listPage / 对外 observe / wait / waitForTask；
 * - 不淘汰的：进行中（含挂着前台管道的）、所属会话还开着、程序发起的任务再多也挤不掉对话任务；父子任务整棵进出；
 * - 迟到的异步尾巴：已移出台账的任务只落库、不再长回内存环；
 * - planTaskEviction 纯函数口径（分类、排序、滞回、孤儿子任务）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as brainPlugin from '../src/plugins/brain';
import { createBrainGateway } from '../src/plugins/brain';
import type { BrainConfig, DelegateTask, LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import { evictionTrigger, planTaskEviction, retentionClassOf, type EvictionTaskLike } from '../src/plugins/brain/task-eviction';

const contexts: Context[] = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const TERMINAL = ['done', 'failed', 'cancelled', 'destroyed'];

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** 让排上的终态淘汰（setImmediate）跑完。 */
async function flushEviction(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/** 立即给结论；请求里带「慢任务」的那一个挂起，等 releaseSlow 放行。 */
class MixedLlm implements LlmClient {
  private slowGate: ((response: LlmChatResponse) => void) | undefined;
  chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    const text = messages.map((message) => message.content).join('\n');
    if (text.includes('慢任务')) return new Promise((resolve) => (this.slowGate = resolve));
    return Promise.resolve({ content: '好了', toolCalls: [] });
  }
  get slowPending(): boolean {
    return this.slowGate !== undefined;
  }
  releaseSlow(): void {
    this.slowGate?.({ content: '慢任务好了', toolCalls: [] });
    this.slowGate = undefined;
  }
}

function tempDb(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-task-eviction-'));
  tmpDirs.push(dir);
  return path.join(dir, 'h.db');
}

async function boot(config: BrainConfig, dbPath: string, options: { taskSession?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: dbPath });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.taskSession === true) ctx.plugin(taskSessionPlugin);
  ctx.plugin(brainPlugin, config);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

/** 发起一个任务并等它收尾（再等排上的淘汰跑完）。 */
async function runToEnd(ctx: Context, request: string, sessionId?: string, toolCallId?: string): Promise<DelegateTask> {
  const task = ctx.brain.delegate(request, 'default', sessionId, toolCallId);
  await waitFor(() => TERMINAL.includes(ctx.brain.lookupTask(task.id)?.status ?? ''));
  await flushEviction();
  return task;
}

/** 按任务 id 的内存台账（私有字段，只在测试里读）。 */
interface Internals {
  tasks: Map<string, unknown>;
  taskMessages: Map<string, unknown>;
  taskMessageSeq: Map<string, unknown>;
  lastProgress: Map<string, unknown>;
  restoredLatest: Map<string, unknown>;
  publishedStatus: Map<string, unknown>;
  distilledTasks: Set<string>;
  tasksByToolCall: Map<string, string>;
  childTasks: Map<string, string[]>;
  publishTaskMessage(task: DelegateTask, role: string, kind: string, content: string): void;
}

function internals(ctx: Context): Internals {
  return ctx.brain as unknown as Internals;
}

describe('终态任务的内存淘汰', () => {
  it('大量终态任务后内存台账有界：自动淘汰按滞回触发，按任务 id 的各张表一起清', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 5 }, tempDb());
    const trigger = evictionTrigger(5);
    const ids: string[] = [];
    for (let index = 0; index < 40; index++) {
      const task = await runToEnd(ctx, `任务${index}`, 'sess_gone', `tc_${index}`);
      ids.push(task.id);
      // 任何时候都不超过触发线（每超一次就裁回 5 棵）
      expect(ctx.brain.list().length).toBeLessThanOrEqual(trigger);
    }
    const kept = new Set(ctx.brain.list().map((task) => task.id));
    expect(kept.size).toBeGreaterThanOrEqual(5);
    // 留下的是最近收尾的那几个
    for (const id of ids.slice(-5)) expect(kept.has(id)).toBe(true);
    expect(ctx.brain.observe(ids[0]!)).toBeUndefined();
    const state = internals(ctx);
    for (const map of [state.tasks, state.taskMessages, state.taskMessageSeq, state.lastProgress, state.publishedStatus]) {
      expect(map.size).toBeLessThanOrEqual(trigger);
    }
    expect(state.distilledTasks.size).toBeLessThanOrEqual(trigger);
    expect(state.tasksByToolCall.size).toBeLessThanOrEqual(trigger);
    // 被淘汰任务的重传去重索引一并清掉；留下的照常可查
    expect(ctx.brain.taskIdForToolCall('sess_gone', 'tc_0')).toBeUndefined();
    expect(ctx.brain.taskIdForToolCall('sess_gone', 'tc_39')).toBe(ids[39]);
    // 手动强制：裁到正好 5 棵
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.list().map((task) => task.id).sort()).toEqual(ids.slice(-5).sort());
  });

  it('被淘汰的任务照样从库读到：getTask / snapshot / messages / listPage / 对外 observe / wait / waitForTask', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 2 }, tempDb());
    const first = await runToEnd(ctx, '最早的任务');
    const messagesBefore = ctx.brain.messages(first.id)!;
    const viewBefore = createBrainGateway(ctx.brain).getTask(first.id)!;
    expect(messagesBefore.length).toBeGreaterThan(0);
    for (let index = 0; index < 4; index++) await runToEnd(ctx, `后来的任务${index}`);
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe(first.id)).toBeUndefined();

    const gateway = createBrainGateway(ctx.brain);
    expect(gateway.list().some((item) => item.id === first.id)).toBe(false);
    // 任务页 / 任务详情：库回落视图与淘汰前的实时视图一致（只少了内存才有的字段）
    expect(gateway.getTask(first.id)).toMatchObject({
      id: first.id,
      status: 'done',
      result: '好了',
      rounds: viewBefore.rounds,
      lastMessage: viewBefore.lastMessage,
      lastMessageKind: viewBefore.lastMessageKind,
      lastProgress: { phase: 'done' },
      pendingSends: 0,
      openPipes: 0,
    });
    expect(ctx.brain.snapshot(first.id)).toMatchObject({ status: 'done', result: '好了', messageCount: messagesBefore.length, progress: { phase: 'done' } });
    // 任务过程（回放 / 详情输出流）：与淘汰前内存环里的逐条一致
    expect(ctx.brain.messages(first.id)).toEqual(messagesBefore);
    expect(ctx.brain.messages(first.id, messagesBefore[0]!.seq)).toEqual(messagesBefore.slice(1));
    // 任务页翻页
    expect(gateway.listPage({ limit: 50 }).find((item) => item.id === first.id)).toMatchObject({ status: 'done', result: '好了' });
    // 对外接口
    expect(gateway.observe(first.id)).toMatchObject({
      id: first.id,
      status: 'done',
      result: '好了',
      lastMessage: viewBefore.lastMessage,
      lastProgress: { phase: 'done' },
    });
    await expect(gateway.wait(first.id, 1_000)).resolves.toMatchObject({ id: first.id, status: 'done', result: '好了' });
    await expect(ctx.brain.waitForTask(first.id, 1_000)).resolves.toMatchObject({ id: first.id, status: 'done', result: '好了' });
    expect(ctx.brain.observe(first.id)).toBeUndefined(); // 只读快照，不回内存
    // 库里也没有：照旧 undefined（REST 404）
    expect(ctx.brain.lookupTask('task_nope')).toBeUndefined();
    expect(gateway.observe('task_nope')).toBeUndefined();
    await expect(gateway.wait('task_nope', 10)).resolves.toBeUndefined();
  });

  it('被淘汰的定时任务从库读回时带着来源：lookupTask / waitForTask 与启动回灌同口径', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, tempDb());
    const { task: cron } = ctx.brain.delegateCron({ id: 'cron_daily', prompt: '汇总今天的日程变化' });
    await waitFor(() => TERMINAL.includes(ctx.brain.lookupTask(cron.id)?.status ?? ''));
    await flushEviction();
    for (let index = 0; index < 3; index++) await runToEnd(ctx, `后来的自动任务${index}`);
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe(cron.id)).toBeUndefined();
    expect(ctx.brain.lookupTask(cron.id)).toMatchObject({ id: cron.id, status: 'done', origin: { kind: 'cron', jobId: 'cron_daily' } });
    await expect(ctx.brain.waitForTask(cron.id, 1_000)).resolves.toMatchObject({ origin: { kind: 'cron', jobId: 'cron_daily' } });
  });

  it('进行中的任务（挂着前台管道）排在名额外也不淘汰；收尾后排到最前，照样留在内存', async () => {
    const llm = new MixedLlm();
    const ctx = await boot({ llm, retainedTaskTrees: 2 }, tempDb());
    const slow = ctx.brain.delegate('慢任务', 'default', 'sess_bg', 'tc_slow');
    await waitFor(() => llm.slowPending);
    for (let index = 0; index < 8; index++) await runToEnd(ctx, `快任务${index}`, 'sess_bg');
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe(slow.id)?.status).toBe('running');
    expect(ctx.brain.pipesOf(slow.id).map((pipe) => pipe.toolCallId)).toEqual(['tc_slow']);
    expect(ctx.brain.taskIdForToolCall('sess_bg', 'tc_slow')).toBe(slow.id);
    expect(ctx.brain.list().length).toBe(3); // 进行中的 1 个 + 最近 2 个

    llm.releaseSlow();
    await waitFor(() => ctx.brain.observe(slow.id)?.status === 'done');
    await flushEviction();
    ctx.brain.evictTerminalTasks({ force: true });
    // 最后活动时间最新：刚收尾的长任务不会一完成就被淘汰
    expect(ctx.brain.observe(slow.id)?.result).toBe('慢任务好了');
    expect(ctx.brain.list().length).toBe(2);
  });

  it('所属会话还开着的任务不淘汰；会话关了才按名额淘汰', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 2 }, tempDb(), { taskSession: true });
    const live = ctx.taskSession.create();
    const own: string[] = [];
    for (let index = 0; index < 3; index++) own.push((await runToEnd(ctx, `本会话任务${index}`, live.id, `tc_live_${index}`)).id);
    const others: string[] = [];
    for (let index = 0; index < 6; index++) others.push((await runToEnd(ctx, `别的会话任务${index}`, 'sess_gone')).id);
    ctx.brain.evictTerminalTasks({ force: true });
    // 开着的会话：任务都在（重传去重 / 委派路由 / 回填还要按任务号回头找）
    for (const id of own) expect(ctx.brain.observe(id)).toBeDefined();
    expect(ctx.brain.taskIdForToolCall(live.id, 'tc_live_0')).toBe(own[0]);
    // 已结束的会话：只留最近 2 棵
    expect(others.filter((id) => ctx.brain.observe(id) !== undefined)).toEqual(others.slice(-2));

    ctx.taskSession.setStatus(live.id, 'closed');
    ctx.brain.evictTerminalTasks({ force: true });
    for (const id of own) expect(ctx.brain.observe(id)).toBeUndefined();
    expect(ctx.brain.taskIdForToolCall(live.id, 'tc_live_0')).toBeUndefined();
  });

  it('程序发起的任务（定时 / 规则闸 / 对外接口，含对外会话）再多也挤不掉对话任务', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 3 }, tempDb());
    const conversation: string[] = [];
    for (let index = 0; index < 3; index++) conversation.push((await runToEnd(ctx, `语音任务${index}`, 'sess_old')).id);
    const program: string[] = [];
    for (let index = 0; index < 12; index++) program.push((await runToEnd(ctx, `自动任务${index}`)).id);
    for (let index = 0; index < 3; index++) program.push((await runToEnd(ctx, `对外会话第${index}轮`, `bsess_api${index}`)).id);
    ctx.brain.evictTerminalTasks({ force: true });
    for (const id of conversation) expect(ctx.brain.observe(id)).toBeDefined();
    expect(program.filter((id) => ctx.brain.observe(id) !== undefined)).toEqual(program.slice(-3));
  });

  it('父子任务整棵进出：父任务被淘汰时子任务一起走，父子关系一并清掉，库里仍能按父任务找回', async () => {
    const dbFile = tempDb();
    const first = await boot({ llm: new MixedLlm() }, dbFile);
    const insert = first.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, cancel_reason, parent_task_id, created_at, updated_at)
       VALUES (?, NULL, ?, ?, 'done', 1, ?, NULL, NULL, ?, ?, ?)`,
    );
    insert.run('task_parent', '查资料写报告', 'default', '报告写好了', null, 1_000, 1_100);
    insert.run('task_child', '查资料', 'subtask', '资料齐了', 'task_parent', 1_010, 1_050);
    await first.stop();
    contexts.splice(contexts.indexOf(first), 1);

    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, dbFile);
    expect(ctx.brain.subtasksOf('task_parent').map((task) => task.id)).toEqual(['task_child']); // 回灌恢复父子关系
    await runToEnd(ctx, '新任务1');
    await runToEnd(ctx, '新任务2');
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe('task_parent')).toBeUndefined();
    expect(ctx.brain.observe('task_child')).toBeUndefined();
    expect(ctx.brain.subtasksOf('task_parent')).toEqual([]);
    expect(internals(ctx).childTasks.has('task_parent')).toBe(false);
    const gateway = createBrainGateway(ctx.brain);
    expect(gateway.getTask('task_child')).toMatchObject({ status: 'done', parentTaskId: 'task_parent', result: '资料齐了' });
    expect(gateway.observe('task_parent')).toMatchObject({ status: 'done', result: '报告写好了' });
  });

  it('listPage 按会话 / 父任务过滤：任务淘汰后，会话回放与子任务面板照样从库查得全（走索引）', async () => {
    const dbFile = tempDb();
    const seed = await boot({ llm: new MixedLlm() }, dbFile);
    const insert = seed.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, cancel_reason, parent_task_id, created_at, updated_at)
       VALUES (?, ?, 'r', 'default', 'done', 1, 'ok', NULL, NULL, ?, ?, ?)`,
    );
    insert.run('task_p1', 'sess_a', null, 1_000, 1_000);
    insert.run('task_c1', 'sess_a', 'task_p1', 1_001, 1_001);
    insert.run('task_c2', 'sess_a', 'task_p1', 1_002, 1_002);
    insert.run('task_p2', 'sess_a', null, 1_003, 1_003);
    insert.run('task_cron', null, null, 1_004, 1_004);
    insert.run('task_cron_child', null, 'task_cron', 1_005, 1_005);
    await seed.stop();
    contexts.splice(contexts.indexOf(seed), 1);

    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, dbFile);
    for (let index = 0; index < 3; index++) await runToEnd(ctx, `新语音任务${index}`, 'sess_b');
    for (let index = 0; index < 3; index++) await runToEnd(ctx, `新自动任务${index}`);
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe('task_p1')).toBeUndefined();
    expect(ctx.brain.observe('task_cron')).toBeUndefined();

    const gateway = createBrainGateway(ctx.brain);
    expect(gateway.listPage({ sessionId: 'sess_a', limit: 200 }).map((item) => item.id)).toEqual(['task_p2', 'task_c2', 'task_c1', 'task_p1']);
    expect(gateway.listPage({ sessionId: 'sess_a', before: 1_002, beforeId: 'task_c2', limit: 2 }).map((item) => item.id)).toEqual(['task_c1', 'task_p1']);
    expect(gateway.listPage({ parentTaskId: 'task_p1', limit: 200 }).map((item) => item.id)).toEqual(['task_c2', 'task_c1']);
    // 不挂会话的父任务（定时任务 / 对外接口）：子任务同样按父任务查得到
    expect(gateway.listPage({ parentTaskId: 'task_cron', limit: 200 }).map((item) => item.id)).toEqual(['task_cron_child']);
    // 还在内存里的任务照样给实时视图（与不过滤的翻页同口径）
    const live = ctx.brain.list().find((task) => task.sessionId === 'sess_b')!;
    expect(gateway.listPage({ sessionId: 'sess_b', limit: 200 }).some((item) => item.id === live.id)).toBe(true);
    // 子任务查询走部分索引，不扫全表
    const plan = ctx.sqlite.db
      .prepare(`EXPLAIN QUERY PLAN SELECT id FROM brain_tasks WHERE parent_task_id = ? ORDER BY created_at DESC, id DESC LIMIT 10`)
      .all('task_p1') as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_brain_tasks_parent');
    // 不带过滤的翻库（任务页「加载更早的任务」，与 task-events.ts taskPage 同一条 SQL）走 (created_at, id) 索引，不整表扫描再排序
    for (const [where, params] of [
      ['', []],
      ['WHERE (created_at < ? OR (created_at = ? AND id < ?))', [1_003, 1_003, 'task_p2']],
    ] as const) {
      const pagePlan = ctx.sqlite.db
        .prepare(`EXPLAIN QUERY PLAN SELECT * FROM brain_tasks ${where} ORDER BY created_at DESC, id DESC LIMIT 200`)
        .all(...params) as Array<{ detail: string }>;
      const detail = pagePlan.map((row) => row.detail).join(' | ');
      expect(detail).toContain('idx_brain_tasks_created');
      expect(detail).not.toContain('TEMP B-TREE');
    }
  });

  it('迟到的异步尾巴：已移出台账的任务只落库、不再长回内存环与续号', async () => {
    const ctx = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, tempDb());
    const old = await runToEnd(ctx, '老任务');
    const stale = ctx.brain.observe(old.id)!;
    const lastSeq = ctx.brain.messages(old.id)!.at(-1)!.seq;
    await runToEnd(ctx, '新任务1');
    await runToEnd(ctx, '新任务2');
    ctx.brain.evictTerminalTasks({ force: true });
    expect(ctx.brain.observe(old.id)).toBeUndefined();

    internals(ctx).publishTaskMessage(stale, 'user', 'control', '迟到的留痕');
    const state = internals(ctx);
    expect(state.taskMessages.has(old.id)).toBe(false);
    expect(state.taskMessageSeq.has(old.id)).toBe(false);
    expect(state.lastProgress.has(old.id)).toBe(false);
    // 落库照常，seq 从库内最大值续上
    expect(ctx.brain.messages(old.id)!.at(-1)).toMatchObject({ seq: lastSeq + 1, kind: 'control', content: '迟到的留痕' });
  });

  it('排上的淘汰在下一拍执行；卸载时撤掉，之后不再动台账', async () => {
    const dbFile = tempDb();
    const seed = await boot({ llm: new MixedLlm() }, dbFile);
    const insert = seed.sqlite.db.prepare(
      `INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at)
       VALUES (?, NULL, 'r', 'default', 'done', 1, 'ok', NULL, ?, ?)`,
    );
    for (let index = 0; index < 5; index++) insert.run(`task_seed${index}`, 1_000 + index, 1_000 + index);
    await seed.stop();
    contexts.splice(contexts.indexOf(seed), 1);
    type Scheduler = { scheduleEviction(): void; evictionPending: unknown };

    // 回灌 5 棵、保留 1 棵：没有任务落终态就不会自动扫；排上之后下一拍裁到 1 棵
    const running = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, dbFile);
    expect(running.brain.list()).toHaveLength(5);
    (running.brain as unknown as Scheduler).scheduleEviction();
    await flushEviction();
    expect(running.brain.list().map((task) => task.id)).toEqual(['task_seed4']);
    await running.stop();
    contexts.splice(contexts.indexOf(running), 1);

    const stopping = await boot({ llm: new MixedLlm(), retainedTaskTrees: 1 }, dbFile);
    const brain = stopping.brain;
    const scheduler = brain as unknown as Scheduler;
    scheduler.scheduleEviction();
    expect(scheduler.evictionPending).toBeDefined();
    await stopping.stop();
    contexts.splice(contexts.indexOf(stopping), 1);
    expect(scheduler.evictionPending).toBeUndefined();
    await flushEviction();
    expect(brain.list()).toHaveLength(5);
  });
});

describe('planTaskEviction 口径', () => {
  const never = (): boolean => false;
  let clock = 0;
  function task(id: string, fields: Partial<EvictionTaskLike> = {}): EvictionTaskLike {
    clock += 1;
    return { id, status: 'done', createdAt: clock, updatedAt: clock, ...fields };
  }

  it('没超过触发线不动；超过就按最后活动时间裁回保留数', () => {
    const tasks = Array.from({ length: 11 }, (_, index) => task(`t${index}`));
    expect(planTaskEviction(tasks, { retain: 10, isLiveSession: never, isSettling: never })).toEqual([]); // 11 ≤ 10 + 1
    tasks.push(task('t11'));
    expect(planTaskEviction(tasks, { retain: 10, isLiveSession: never, isSettling: never }).sort()).toEqual(['t0', 't1']);
    // force：超过保留数就裁
    expect(planTaskEviction(tasks.slice(0, 11), { retain: 10, isLiveSession: never, isSettling: never, force: true })).toEqual(['t0']);
  });

  it('任务树：子任务跟着父任务走，最后活动时间取整棵树里最新的；父任务不在台账里的子任务自成一棵', () => {
    const parent = task('parent', { createdAt: 1, updatedAt: 2 });
    const child = task('child', { parentTaskId: 'parent', createdAt: 3, updatedAt: 100 }); // 子任务刚有动静
    const orphan = task('orphan', { parentTaskId: 'gone', createdAt: 4, updatedAt: 5 });
    const others = [task('a', { updatedAt: 50 }), task('b', { updatedAt: 60 })];
    const evicted = planTaskEviction([parent, child, orphan, ...others], { retain: 2, isLiveSession: never, isSettling: never, force: true });
    expect(evicted.sort()).toEqual(['a', 'orphan']); // parent 树（最后活动 100）与 b（60）留下
    const evictedTree = planTaskEviction([task('p2', { updatedAt: 1 }), task('c2', { parentTaskId: 'p2', updatedAt: 2 }), task('x', { updatedAt: 90 })], {
      retain: 1,
      isLiveSession: never,
      isSettling: never,
      force: true,
    });
    expect(evictedTree.sort()).toEqual(['c2', 'p2']); // 整棵一起走
  });

  it('树里有未到终态的任务、会话还开着、收尾未完 → 不淘汰（照样占名额）', () => {
    const tasks = [
      task('running', { status: 'running', updatedAt: 1 }),
      task('cancelling', { status: 'cancelling', updatedAt: 2 }),
      task('p', { updatedAt: 3 }),
      task('c', { parentTaskId: 'p', status: 'waiting_tool', updatedAt: 4 }),
      task('live', { sessionId: 'sess_live', updatedAt: 5 }),
      task('settling', { updatedAt: 6 }),
      task('old', { updatedAt: 7 }),
      task('new1', { updatedAt: 100 }),
      task('new2', { updatedAt: 101 }),
    ];
    const evicted = planTaskEviction(tasks, {
      retain: 2,
      isLiveSession: (sessionId) => sessionId === 'sess_live',
      isSettling: (id) => id === 'settling',
      force: true,
    });
    expect(evicted).toEqual(['old']);
  });

  it('两类分开算：对话任务（语音会话）与程序发起的任务（无会话 / 对外会话 bsess_*）', () => {
    expect(retentionClassOf({ sessionId: 'sess_ab12cd34' })).toBe('conversation');
    expect(retentionClassOf({})).toBe('program');
    expect(retentionClassOf({ sessionId: 'bsess_ab12cd34' })).toBe('program');
    const tasks = [
      task('v1', { sessionId: 'sess_1', updatedAt: 1 }),
      task('v2', { sessionId: 'sess_1', updatedAt: 2 }),
      ...Array.from({ length: 6 }, (_, index) => task(`p${index}`, { updatedAt: 10 + index })),
      task('api', { sessionId: 'bsess_1', updatedAt: 3 }),
    ];
    const evicted = planTaskEviction(tasks, { retain: 2, isLiveSession: never, isSettling: never, force: true });
    expect(evicted.sort()).toEqual(['api', 'p0', 'p1', 'p2', 'p3']); // 对话任务两棵都在
  });
});
