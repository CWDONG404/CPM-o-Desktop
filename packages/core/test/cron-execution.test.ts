/**
 * 定时任务到点执行（cron 插件 fire → brain.delegateCron）：
 * a. 到点以 prompt 建一个后台任务（来源 cron、挂 jobId、不挂会话 / 没有前台调用），lastTaskId 记下、总线照发；
 *    定时任务尾注与运行时上下文只进任务正文尾部，system 段不带前台委派协议；
 * b. 一次性任务只触发一次（模拟重启后也不再触发）；c. 停用任务不触发；
 * d. 与 schedule 规则并存不重复执行同一件事（同提示词去重；别的动作照常叠加；旧版未绑定规则不命中）；
 * e. 上一轮没做完跳过本轮不叠跑；f. brain 缺席只记账、调度照常；g. origin 落库与回灌；
 * h. 定时任务发起的执行不提炼记忆；i. cron_schedule 防失控（周期定时任务发起的任务不许再建周期任务）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, Rule } from '@cpmo/protocol';
import { BUS_TOPIC_CEREBELLUM_STANDALONE, BUS_TOPIC_CRON, MEMORY_DB, METRIC_KIND_CRON_FIRED } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import * as cronPlugin from '../src/plugins/cron';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import {
  BACKGROUND_DELEGATION_PROTOCOL,
  createBrainGateway,
  cronOriginNote,
  describeCronSchedule,
  type DelegateTask,
  type LlmChatResponse,
  type LlmClient,
  type LlmMessage,
} from '../src/plugins/brain';
import { createCronScheduleTool } from '../src/plugins/brain/center-tools';
import { storedTaskView } from '../src/plugins/brain/task-views';
import type { BrainTaskRow } from '../src/plugins/brain/task-events';

/** 假时钟锚点：整分钟边界（与 cron-center.test 同口径）。 */
const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();
const SECOND = 1_000;

/** 可控的任务模型替身：记下每次请求；hold 打开时请求挂起（任务一直跑着），release() 才答。 */
class ScriptedLlm implements LlmClient {
  readonly calls: LlmMessage[][] = [];
  hold = false;
  reply = '已经汇总好了：今天有 3 件待办。';
  private readonly waiting: Array<() => void> = [];

  async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    this.calls.push(messages.map((message) => ({ ...message })));
    if (this.hold) await new Promise<void>((resolve) => this.waiting.push(resolve));
    return { content: this.reply, toolCalls: [] };
  }

  /** 放行全部挂起的请求，之后的请求不再挂起。 */
  release(): void {
    this.hold = false;
    for (const resolve of this.waiting.splice(0)) resolve();
  }

  /** 记忆提炼 / 规则生成的请求（它们的 user 消息以「任务请求：」开头）。 */
  distillCalls(): LlmMessage[][] {
    return this.calls.filter((messages) => messages.some((message) => message.role === 'user' && message.content.startsWith('任务请求：')));
  }
}

interface TraceEntry {
  kind: string;
  summary: string;
  data: unknown;
}

interface Booted {
  ctx: Context;
  llm: ScriptedLlm;
  trace: TraceEntry[];
}

interface BootOptions {
  brain?: boolean;
  ruleGate?: boolean;
  memory?: boolean;
  dbFile?: string;
  autoStart?: boolean;
}

const booted: Booted[] = [];
const tmpDirs: string[] = [];

/** SQLite(内存库 / 临时库文件) + 总线 + 配置中心 + 指标 + 流水账替身 + brain(替身 LLM) + cron (+ 规则闸 / 记忆)。 */
async function boot(options: BootOptions = {}): Promise<Booted> {
  const ctx = new Context();
  const llm = new ScriptedLlm();
  const trace: TraceEntry[] = [];
  ctx.plugin(SqliteService, { path: options.dbFile ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(metricsPlugin);
  // 流水账替身：brain / cron / rule-gate 都按 ctx.traceLog 现取（可选依赖）
  ctx.provide('traceLog', {
    append: (kind: string, summary: string, data?: unknown) => void trace.push({ kind, summary, data }),
  } as unknown as Context['traceLog']);
  if (options.memory === true) ctx.plugin(memoryPlugin);
  if (options.brain !== false) ctx.plugin(brainPlugin, { llm });
  ctx.plugin(cronPlugin, { autoStart: options.autoStart ?? true });
  if (options.ruleGate === true) ctx.plugin(ruleGatePlugin);
  await ctx.start();
  const entry = { ctx, llm, trace };
  booted.push(entry);
  return entry;
}

/** 让出若干拍（微任务 + 到期的 0ms 定时器）：总线投递、反射弧、ReAct 收尾在这里落地。假时钟下不推进时间。 */
async function settle(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** 某个定时任务发起的全部后台任务（内存台账）。 */
function tasksOf(ctx: Context, jobId: string): DelegateTask[] {
  return ctx.brain.list().filter((task) => task.origin?.kind === 'cron' && task.origin.jobId === jobId);
}

/** cron_fired 指标的 payload（触发顺序）。 */
function fireOutcomes(ctx: Context, jobId: string): Array<{ outcome: string; taskId?: string }> {
  const rows = ctx.sqlite.db
    .prepare('SELECT ref_id, payload FROM metrics_events WHERE kind = ? ORDER BY id')
    .all(METRIC_KIND_CRON_FIRED) as Array<{ ref_id: string; payload: string | null }>;
  return rows.filter((row) => row.ref_id === jobId).map((row) => JSON.parse(row.payload ?? '{}') as { outcome: string; taskId?: string });
}

function collect(ctx: Context, topic: string): BusMessage[] {
  const seen: BusMessage[] = [];
  ctx.bus.subscribe(topic, (message) => void seen.push(message), { subscriber: 'test:cron-exec' });
  return seen;
}

function makeRule(partial: Partial<Rule> & Pick<Rule, 'id' | 'trigger' | 'action'>): Rule {
  return { source: 'user', priority: 2, cooldown_ms: 0, enabled: true, ...partial };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(async () => {
  // 先放行挂起的模型请求（任务收尾），再回真时钟卸载：卸载期间新起的计时器走真时钟，不会卡住
  for (const { llm } of booted) llm.release();
  if (vi.isFakeTimers()) await settle();
  vi.useRealTimers();
  for (const { ctx } of booted.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('到点执行', () => {
  it('a. 到点以 prompt 建一个后台任务：来源 cron、挂 jobId、不挂会话也没有前台调用；lastTaskId 记下，总线照发', async () => {
    const { ctx, llm } = await boot();
    llm.hold = true;
    const seen = collect(ctx, BUS_TOPIC_CRON);
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '汇总今天的待办，发给我看' });

    await vi.advanceTimersByTimeAsync(SECOND);
    const tasks = tasksOf(ctx, job.id);
    expect(tasks).toHaveLength(1);
    expect(ctx.brain.list()).toHaveLength(1); // 恰好一个后台任务
    const task = tasks[0]!;
    expect(task.request).toBe('汇总今天的待办，发给我看');
    expect(task.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(task.sessionId).toBeUndefined();
    expect(task.toolCallId).toBeUndefined();
    expect(task.pipes ?? []).toEqual([]);
    expect(task.parentTaskId).toBeUndefined();
    expect(task.status).toBe('running');
    expect(ctx.cron.get(job.id)?.lastTaskId).toBe(task.id);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + SECOND);

    await settle();
    // 总线消息照旧（summary / source / body_ref 不变，schedule 规则依赖它）
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body_ref).toBe(job.id);
    expect(seen[0]?.source).toBe('cron');
    expect(seen[0]?.summary).toBe('定时任务触发：汇总今天的待办，发给我看');
    expect(fireOutcomes(ctx, job.id)).toEqual([{ outcome: 'started', taskId: task.id }]);

    // 首次模型请求：尾注 + 运行时上下文只进 user 正文尾部；system 段不带前台委派协议（没有前台调用可回填）
    expect(llm.calls).toHaveLength(1);
    const first = llm.calls[0]!;
    const system = first.find((message) => message.role === 'system')!;
    const user = first.find((message) => message.role === 'user')!;
    expect(system.content).not.toContain(BACKGROUND_DELEGATION_PROTOCOL);
    expect(system.content).not.toContain('[定时任务]');
    expect(system.content).not.toContain('current_time_iso=');
    expect(user.content.startsWith('汇总今天的待办，发给我看')).toBe(true);
    expect(user.content).toContain(cronOriginNote(job.id, '每 1 秒'));
    expect(user.content).toContain('current_time_iso=');
    expect(user.content.indexOf('[定时任务]')).toBeLessThan(user.content.indexOf('current_time_iso='));
    expect(user.content).not.toContain('session_id=');

    // 收尾：结论照常落定（结论的送达由前台通知器「无管道收尾」/ 界面提醒负责，服务端不另拼前台消息）
    llm.release();
    await settle();
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(ctx.brain.observe(task.id)?.result).toBe(llm.reply);
  });

  it('a. 尾注文案：时间安排按任务形态描述，任务已删就去掉括号部分', () => {
    expect(describeCronSchedule({ expr: '0 8 * * *', intervalMs: null, onceAt: null })).toBe('cron 0 8 * * *');
    expect(describeCronSchedule({ expr: null, intervalMs: 30 * 60_000, onceAt: null })).toBe('每 30 分钟');
    expect(describeCronSchedule({ expr: null, intervalMs: 90_000, onceAt: null })).toBe('每 1.5 分钟');
    expect(describeCronSchedule({ expr: null, intervalMs: 15_000, onceAt: null })).toBe('每 15 秒');
    expect(describeCronSchedule({ expr: null, intervalMs: null, onceAt: T0 })).toBe('一次性');
    expect(describeCronSchedule(undefined)).toBeUndefined();
    expect(cronOriginNote('cron_ab12cd34', 'cron 0 8 * * *')).toBe(
      '[定时任务] 这次执行是定时任务 cron_ab12cd34（cron 0 8 * * *）到点自动发起的，不是用户刚说的话：用户此刻可能不在，不要向用户提问，' +
        '缺条件就按最合理的假设做完并在结论里注明；结论写成一两句能直接给用户看的话。只做这一次要做的事，不要为它再创建定时任务。',
    );
    const orphan = cronOriginNote('cron_ab12cd34');
    expect(orphan).toContain('定时任务 cron_ab12cd34 到点自动发起的');
    expect(orphan).not.toContain('（');
  });

  it('b. 一次性任务只触发一次：继续推进、模拟重启（再 start 一次）后仍只有 1 个任务，且不可 resume', async () => {
    const { ctx } = await boot();
    const job = ctx.cron.create({ onceAt: T0 + 2 * SECOND, prompt: '提醒我给客户回电话' });

    await vi.advanceTimersByTimeAsync(2 * SECOND + 1);
    await settle();
    expect(tasksOf(ctx, job.id)).toHaveLength(1);
    expect(ctx.cron.get(job.id)?.enabled).toBe(false);

    await vi.advanceTimersByTimeAsync(10 * SECOND);
    ctx.cron.start(); // 模拟重启：启动恢复只停用过期未触发的一次性任务，已触发的不补
    await vi.advanceTimersByTimeAsync(10 * SECOND);
    expect(ctx.cron.runDue(Date.now() + 60 * SECOND)).toBe(0);
    await settle();
    expect(tasksOf(ctx, job.id)).toHaveLength(1);
    expect(fireOutcomes(ctx, job.id).map((item) => item.outcome)).toEqual(['started']);
    expect(ctx.cron.resume(job.id)).toBe(false);
  });

  it('c. 停用任务不触发：触发过一次后暂停，越过多个槽位都不再发起；建好就暂停的从没触发过', async () => {
    const { ctx } = await boot();
    const seen = collect(ctx, BUS_TOPIC_CRON);
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '巡检一次服务' });
    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    expect(tasksOf(ctx, job.id)).toHaveLength(1);

    expect(ctx.cron.pause(job.id)).toBe(true);
    const idle = ctx.cron.create({ intervalMs: SECOND, startAt: Date.now(), prompt: '从没跑过的任务' });
    expect(ctx.cron.pause(idle.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    await settle();
    expect(tasksOf(ctx, job.id)).toHaveLength(1);
    expect(tasksOf(ctx, idle.id)).toHaveLength(0);
    expect(ctx.cron.get(idle.id)?.lastRunAt).toBeNull();
    expect(ctx.cron.get(idle.id)?.lastTaskId).toBeUndefined();
    expect(seen).toHaveLength(1); // 停用期间连总线消息都没有
  });
});

describe('d. 与 schedule 规则并存', () => {
  /** 规则闸反射弧的执行结果（经流水账 rule-gate.g3.fired）。 */
  const reflexOutcomes = (trace: TraceEntry[], ruleId: string): Array<{ status: string; detail: string }> =>
    trace
      .filter((entry) => entry.kind === 'rule-gate.g3.fired' && (entry.data as { ruleId?: string }).ruleId === ruleId)
      .map((entry) => entry.data as { status: string; detail: string });

  it('delegate 的话就是定时任务自己的提示词（空白不同也算）：只有定时任务那一个任务，反射弧回去重说明', async () => {
    const { ctx, trace } = await boot({ ruleGate: true });
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '汇总 今天的待办' });
    // 归一口径：首尾空白去掉、连续空白压成一个（「  汇总\n\n今天的待办 」与「汇总 今天的待办」相同）
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_same',
        trigger: { kind: 'schedule', params: { jobId: job.id } },
        action: { kind: 'delegate', payload: { request: '  汇总\n\n今天的待办 ' } },
      }),
    );

    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    const all = ctx.brain.list();
    expect(all).toHaveLength(1);
    expect(all[0]?.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(reflexOutcomes(trace, 'rule_same')).toEqual([
      expect.objectContaining({ status: 'ok', detail: `与定时任务 ${job.id} 自己的提示词相同，定时任务到点已在执行，不重复发起` }),
    ]);
  });

  it('delegate 别的话照常叠加：共 2 个任务，规则发起的那个没有 origin', async () => {
    const { ctx, trace } = await boot({ ruleGate: true });
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '汇总今天的待办' });
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_other',
        trigger: { kind: 'schedule', params: { jobId: job.id } },
        action: { kind: 'delegate', payload: { request: '顺便看看明天的天气' } },
      }),
    );

    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    const all = ctx.brain.list();
    expect(all).toHaveLength(2);
    expect(tasksOf(ctx, job.id).map((task) => task.request)).toEqual(['汇总今天的待办']);
    const byRule = all.find((task) => task.request === '顺便看看明天的天气');
    expect(byRule).toBeDefined();
    expect(byRule?.origin).toBeUndefined();
    expect(reflexOutcomes(trace, 'rule_other')).toEqual([expect.objectContaining({ status: 'ok', detail: `已委派 ${byRule!.id}` })]);
  });

  it('delegate payload 只有旧版规则页写的 prompt 键也能执行；两个键都没有照旧折叠为 failed', async () => {
    const { ctx, trace } = await boot({ ruleGate: true });
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '汇总今天的待办' });
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_legacy_prompt',
        trigger: { kind: 'schedule', params: { jobId: job.id } },
        action: { kind: 'delegate', payload: { prompt: '再整理一下邮件' } },
      }),
    );

    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    expect(ctx.brain.list().map((task) => task.request).sort()).toEqual(['再整理一下邮件', '汇总今天的待办'].sort());
    expect(reflexOutcomes(trace, 'rule_legacy_prompt')).toEqual([expect.objectContaining({ status: 'ok' })]);
    expect(reflexOutcomes(trace, 'rule_legacy_prompt')[0]?.detail).toMatch(/^已委派 task_/);

    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({ id: 'rule_empty', trigger: { kind: 'schedule', params: { jobId: job.id } }, action: { kind: 'delegate', payload: {} } }),
      matchedAt: Date.now(),
      matched: `cron:${job.id}`,
      cronJobId: job.id,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.detail).toContain('delegate 动作缺 request');
    expect(ctx.brain.list()).toHaveLength(2);
  });

  it('speak 规则照常发 cerebellum.standalone；{jobId:"*"} 与 {} 命中任一定时任务；旧版 {expr} 规则不命中、只记一次未绑定', async () => {
    const { ctx, trace } = await boot({ ruleGate: true });
    const spoken = collect(ctx, BUS_TOPIC_CEREBELLUM_STANDALONE);
    const jobA = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '任务 A' });
    const jobB = ctx.cron.create({ intervalMs: 2 * SECOND, startAt: T0, prompt: '任务 B' });
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_speak_a', trigger: { kind: 'schedule', params: { jobId: jobA.id } }, action: { kind: 'speak', payload: { text: 'A 到点了' } } }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_star', trigger: { kind: 'schedule', params: { jobId: '*' } }, action: { kind: 'speak', payload: { text: '有定时任务到点' } } }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_empty_params', trigger: { kind: 'schedule', params: {} }, action: { kind: 'speak', payload: { text: '空参数也算全部' } } }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_legacy_expr', trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'speak', payload: { text: '旧版规则' } } }),
    );

    await vi.advanceTimersByTimeAsync(2 * SECOND); // A 触发两次（1s、2s），B 触发一次（2s）
    await settle();
    const texts = spoken.map((message) => message.summary);
    expect(texts.filter((text) => text === 'A 到点了')).toHaveLength(2);
    expect(texts.filter((text) => text === '有定时任务到点')).toHaveLength(3);
    expect(texts.filter((text) => text === '空参数也算全部')).toHaveLength(3);
    expect(texts).not.toContain('旧版规则');
    expect(spoken.every((message) => message.source === 'rule-gate')).toBe(true);
    const unbound = trace.filter((entry) => entry.kind === 'rule-gate.g2.unbound');
    expect(unbound).toHaveLength(1);
    expect(unbound[0]?.summary).toBe('schedule 规则 rule_legacy_expr 没绑定定时任务（params 缺 jobId），不会触发');
    // 定向规则的命中带上触发它的定时任务
    const message: BusMessage = {
      id: 'm1', topic: BUS_TOPIC_CRON, priority: 1, summary: 'x', source: 'cron', hop: 0, max_hop: 4, created_at: Date.now(), body_ref: jobB.id,
    };
    const hits = ctx.ruleGate.matchBusMessage(message);
    expect(hits.map((hit) => hit.rule.id).sort()).toEqual(['rule_empty_params', 'rule_star']);
    expect(hits.every((hit) => hit.cronJobId === jobB.id)).toBe(true);
    // 定时任务自己照常执行（规则只是叠加）
    expect(tasksOf(ctx, jobA.id).length).toBeGreaterThanOrEqual(1);
    expect(tasksOf(ctx, jobB.id)).toHaveLength(1);
  });
});

describe('e/f. 不叠跑、brain 缺席与出错隔离', () => {
  it('e. 上一轮没做完：第二个槽位不建新任务（skipped；槽位照样消耗、总线照发）；做完后下个槽位再建', async () => {
    const { ctx, llm, trace } = await boot();
    llm.hold = true;
    const seen = collect(ctx, BUS_TOPIC_CRON);
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '跑一遍日报' });
    await vi.advanceTimersByTimeAsync(SECOND);
    const first = tasksOf(ctx, job.id)[0]!;
    expect(first.status).toBe('running');

    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    expect(tasksOf(ctx, job.id)).toHaveLength(1);
    expect(fireOutcomes(ctx, job.id)).toEqual([
      { outcome: 'started', taskId: first.id },
      { outcome: 'skipped', taskId: first.id },
    ]);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 2 * SECOND); // 槽位照样消耗
    expect(ctx.cron.get(job.id)?.lastTaskId).toBe(first.id); // 跳过的那次不改它
    expect(seen).toHaveLength(2);
    expect(trace.filter((entry) => entry.kind === 'cron.fired').map((entry) => entry.summary)).toEqual([
      `定时任务 ${job.id} 到点：已发起后台任务 ${first.id}`,
      `定时任务 ${job.id} 到点：上一轮发起的任务 ${first.id} 还没做完，本轮跳过`,
    ]);
    expect(llm.calls).toHaveLength(1); // 没有第二次模型请求

    llm.release();
    await settle();
    expect(ctx.brain.observe(first.id)?.status).toBe('done');
    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    const tasks = tasksOf(ctx, job.id);
    expect(tasks).toHaveLength(2);
    const second = tasks.find((task) => task.id !== first.id)!;
    expect(fireOutcomes(ctx, job.id).map((item) => item.outcome)).toEqual(['started', 'skipped', 'started']);
    expect(ctx.cron.get(job.id)?.lastTaskId).toBe(second.id);
  });

  it('e. delegateCron 判定：pending / running / waiting_tool / paused / cancelling 算没收尾；终态、别的定时任务的不算', async () => {
    const { ctx, llm } = await boot({ autoStart: false });
    llm.hold = true;
    const job = { id: 'cron_judge', prompt: '判定用' };
    const first = ctx.brain.delegateCron(job);
    expect(first.skipped).toBe(false);
    for (const status of ['pending', 'running', 'waiting_tool', 'paused', 'cancelling'] as const) {
      first.task.status = status;
      const again = ctx.brain.delegateCron(job);
      expect(again).toEqual({ task: first.task, skipped: true });
    }
    // 别的定时任务不受影响
    expect(ctx.brain.delegateCron({ id: 'cron_other', prompt: '别的' }).skipped).toBe(false);
    for (const status of ['done', 'failed', 'cancelled'] as const) {
      first.task.status = status;
      const next = ctx.brain.delegateCron(job);
      expect(next.skipped).toBe(false);
      expect(next.task.id).not.toBe(first.task.id);
      next.task.status = 'done'; // 让下一轮判定只看 first
    }
  });

  it('f. brain 缺席：到点不抛错、总线照发、outcome=no_brain，后续槽位照常触发', async () => {
    const { ctx, trace } = await boot({ brain: false });
    const seen = collect(ctx, BUS_TOPIC_CRON);
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '没有任务模型也要记账' });
    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    expect(seen).toHaveLength(1);
    expect(fireOutcomes(ctx, job.id)).toEqual([{ outcome: 'no_brain' }]);
    expect(ctx.cron.get(job.id)?.lastTaskId).toBeUndefined();
    expect(trace.find((entry) => entry.kind === 'cron.fired')?.summary).toBe(`定时任务 ${job.id} 到点：任务模型未装配，没有执行`);

    await vi.advanceTimersByTimeAsync(2 * SECOND);
    await settle();
    expect(seen).toHaveLength(3);
    expect(ctx.cron.get(job.id)?.lastRunAt).toBe(T0 + 3 * SECOND);
  });

  it('发起出错只记账（outcome=failed，槽位已消耗不重试）；坏任务不挡别的任务，定时器链不断', async () => {
    const { ctx, trace } = await boot();
    const seen = collect(ctx, BUS_TOPIC_CRON);
    const good = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '好任务' });
    const broken = ctx.cron.create({ expr: '* * * * * *', prompt: '库里被改坏的任务' });
    ctx.sqlite.db.prepare("UPDATE cron_jobs SET expr = 'not a cron' WHERE id = ?").run(broken.id);
    const spy = vi.spyOn(ctx.brain, 'delegateCron').mockImplementationOnce(() => {
      throw new Error('boom');
    });

    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fireOutcomes(ctx, good.id)).toEqual([{ outcome: 'failed' }]);
    expect(trace.find((entry) => entry.kind === 'cron.fired')?.summary).toBe(`定时任务 ${good.id} 到点：发起后台任务失败（boom）`);
    expect(trace.some((entry) => entry.kind === 'cron.fire.failed' && (entry.data as { jobId: string }).jobId === broken.id)).toBe(true);
    expect(ctx.cron.get(good.id)?.lastRunAt).toBe(T0 + SECOND);

    await vi.advanceTimersByTimeAsync(2 * SECOND);
    await settle();
    expect(fireOutcomes(ctx, good.id).map((item) => item.outcome)).toEqual(['failed', 'started', 'started']);
    expect(seen.filter((message) => message.body_ref === good.id)).toHaveLength(3);
    expect(seen.some((message) => message.body_ref === broken.id)).toBe(false);
  });
});

describe('g. origin 落库与回灌', () => {
  it('brain_tasks.origin 存 JSON，任务视图带 origin；普通任务为 NULL、视图不带', async () => {
    const { ctx } = await boot();
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '整理收件箱' });
    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    const task = tasksOf(ctx, job.id)[0]!;
    const originOf = (id: string) => (ctx.sqlite.db.prepare('SELECT origin FROM brain_tasks WHERE id = ?').get(id) as { origin: string | null }).origin;
    expect(JSON.parse(originOf(task.id)!)).toEqual({ kind: 'cron', jobId: job.id });
    const plain = ctx.brain.delegate('普通任务');
    await settle();
    expect(originOf(plain.id)).toBeNull();

    const gateway = createBrainGateway(ctx.brain);
    expect(gateway.getTask(task.id)?.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(gateway.list().find((view) => view.id === task.id)?.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(gateway.getTask(plain.id)).not.toHaveProperty('origin');
    expect(gateway.listPage({}).find((view) => view.id === task.id)?.origin).toEqual({ kind: 'cron', jobId: job.id });
  });

  it('storedTaskView 读回 origin；坏 JSON / 形状不对一律忽略', () => {
    const row: BrainTaskRow = {
      id: 'task_x',
      session_id: null,
      request: '整理收件箱',
      mode: 'default',
      status: 'done',
      rounds: 1,
      result: '好了',
      error: null,
      cancel_reason: null,
      parent_task_id: null,
      origin: '{"kind":"cron","jobId":"cron_1"}',
      created_at: 1,
      updated_at: 2,
    };
    expect(storedTaskView(row, undefined).origin).toEqual({ kind: 'cron', jobId: 'cron_1' });
    for (const bad of ['not json', '{"kind":"api","jobId":"x"}', '{"kind":"cron"}', '{"kind":"cron","jobId":""}', '[]', 'null', '', null]) {
      expect(storedTaskView({ ...row, origin: bad }, undefined)).not.toHaveProperty('origin');
    }
  });

  it('重启回灌：同一库文件重建上下文后任务仍带 origin（重启前没做完的收口为 failed），不挡下一轮', async () => {
    vi.useRealTimers(); // 真时钟 + 临时库文件：两个上下文先后打开同一个库
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cron-exec-'));
    tmpDirs.push(dir);
    const dbFile = path.join(dir, 'h.db');

    const first = await boot({ dbFile, autoStart: false });
    first.llm.hold = true; // 进程「被杀」时任务还在跑
    const job = first.ctx.cron.create({ intervalMs: 60_000, startAt: Date.now(), prompt: '每分钟看一眼告警' });
    expect(first.ctx.cron.runDue(Date.now() + 60_000)).toBe(1);
    const task = tasksOf(first.ctx, job.id)[0]!;
    await first.ctx.stop();
    booted.splice(booted.indexOf(first), 1);
    first.llm.release();

    const second = await boot({ dbFile, autoStart: false });
    const restored = second.ctx.brain.observe(task.id);
    expect(restored?.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(restored?.status).toBe('failed');
    expect(createBrainGateway(second.ctx.brain).getTask(task.id)?.origin).toEqual({ kind: 'cron', jobId: job.id });
    expect(second.ctx.cron.get(job.id)?.lastTaskId).toBe(task.id);

    expect(second.ctx.cron.runDue(Date.now() + 120_000)).toBe(1);
    const tasks = tasksOf(second.ctx, job.id);
    expect(tasks).toHaveLength(2);
    expect(second.ctx.cron.get(job.id)?.lastTaskId).toBe(tasks.find((item) => item.id !== task.id)?.id);
  });
});

describe('h. 不提炼记忆', () => {
  it('定时任务发起的执行收尾不发提炼请求、记 brain.distill.skipped；同样内容的普通任务照常提炼', async () => {
    const { ctx, llm, trace } = await boot({ memory: true });
    // 内容够长：不然普通任务也会被「琐碎任务闸」跳过，对照就没意义了
    const request = '把本周所有项目的进展整理成一份周报，'.repeat(8);
    llm.reply = `周报已整理：${'进展顺利。'.repeat(30)}`;
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: request });
    await vi.advanceTimersByTimeAsync(SECOND);
    await settle();
    const task = tasksOf(ctx, job.id)[0]!;
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    expect(llm.distillCalls()).toHaveLength(0);
    expect(trace).toContainEqual(
      expect.objectContaining({
        kind: 'brain.distill.skipped',
        summary: '定时任务到点发起的执行不提炼记忆（不覆盖前台「上次会话摘要」、不生成规则）',
      }),
    );
    expect(ctx.cron.pause(job.id)).toBe(true);

    const plain = ctx.brain.delegate(request);
    await settle();
    expect(ctx.brain.observe(plain.id)?.status).toBe('done');
    expect(llm.distillCalls().length).toBeGreaterThanOrEqual(1);
  });
});

describe('i. cron_schedule 防失控', () => {
  const schedule = (ctx: Context, taskId: string, args: Record<string, unknown>) =>
    ctx.brain.toolExecutor.execute('cron_schedule', JSON.stringify(args), { taskId });
  const refusal = (jobId: string): string =>
    `[已拒绝] 这次执行本身就是周期定时任务 ${jobId} 到点发起的：不要再建周期定时任务（每触发一次就会多出一个）。` +
    '把本次要做的事做完即可；需要一次性的后续提醒可以用 once_at。';

  it('周期定时任务发起的任务：expr 被拒、不建任务（任务删了也照样拒）；once_at 允许', async () => {
    const { ctx, llm } = await boot();
    llm.hold = true;
    const job = ctx.cron.create({ intervalMs: SECOND, startAt: T0, prompt: '提醒我写日报' });
    await vi.advanceTimersByTimeAsync(SECOND);
    const task = tasksOf(ctx, job.id)[0]!;

    expect((await schedule(ctx, task.id, { expr: '0 18 * * *', prompt: '每天六点提醒写日报' })).spoken).toBe(refusal(job.id));
    expect(ctx.cron.list()).toHaveLength(1);
    const once = await schedule(ctx, task.id, { once_at: T0 + 3_600_000, prompt: '一小时后再提醒一次' });
    expect(once.spoken).toMatch(/^已创建定时任务 cron_/);
    expect(ctx.cron.list()).toHaveLength(2);

    expect(ctx.cron.remove(job.id)).toBe(true);
    expect((await schedule(ctx, task.id, { expr: '0 18 * * *', prompt: '每天六点提醒写日报' })).spoken).toBe(refusal(job.id));
    // 参数错误行为不变（先校验参数）
    expect((await schedule(ctx, task.id, { expr: '0 18 * * *' })).spoken).toContain('[参数错误] cron_schedule');
  });

  it('普通任务不受影响；触发源是仍存在的一次性任务时 expr 允许', async () => {
    const { ctx, llm } = await boot();
    llm.hold = true;
    const plain = ctx.brain.delegate('帮我每天早上八点提醒喝水');
    expect((await schedule(ctx, plain.id, { expr: '0 8 * * *', prompt: '提醒喝水' })).spoken).toMatch(/^已创建定时任务/);

    const once = ctx.cron.create({ onceAt: T0 + 2 * SECOND, prompt: '到点后安排每天的提醒' });
    await vi.advanceTimersByTimeAsync(2 * SECOND);
    const fromOnce = tasksOf(ctx, once.id)[0]!;
    expect(fromOnce).toBeDefined();
    expect((await schedule(ctx, fromOnce.id, { expr: '0 9 * * *', prompt: '每天九点提醒' })).spoken).toMatch(/^已创建定时任务/);
    expect(ctx.cron.list()).toHaveLength(3);
  });

  it('子任务按顶层任务判定（工具直接装配，台账查询注入）', async () => {
    const { ctx } = await boot({ brain: false, autoStart: false });
    const base = { request: 'r', mode: 'default', status: 'running' as const, rounds: 1, createdAt: 0, updatedAt: 0 };
    const ledger = new Map<string, DelegateTask>([
      ['task_parent', { ...base, id: 'task_parent', origin: { kind: 'cron', jobId: 'cron_gone' } }],
      ['task_child', { ...base, id: 'task_child', mode: 'subtask', parentTaskId: 'task_parent' }],
      ['task_plain', { ...base, id: 'task_plain' }],
    ]);
    const tool = createCronScheduleTool(ctx, (taskId) => ledger.get(taskId));
    expect((await tool.execute({ expr: '* * * * *', prompt: 'x' }, { taskId: 'task_child' })).spoken).toBe(refusal('cron_gone'));
    expect((await tool.execute({ expr: '* * * * *', prompt: 'x' }, { taskId: 'task_plain' })).spoken).toMatch(/^已创建定时任务/);
    expect((await tool.execute({ once_at: T0 + 1_000, prompt: 'x' }, { taskId: 'task_child' })).spoken).toMatch(/^已创建定时任务/);
  });
});
