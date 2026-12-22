/**
 * 主动进度（proactive-progress.ts + interaction-bridge 接线）：
 * - 节奏器（纯逻辑，假时钟）：首报 20 s；之后从前台上次听到起算间隔 40 s、每报一次 ×1.5、封顶 3 倍；内容没变不报，
 *   沉默满两个间隔照报；用户在说 / 模型在说 / 前台刚收到回填时顺延；会话内两句至少隔 15 s；查询回答（heard）顺延；
 *   打断（hush）顺延；收尾 / 在等用户（compose 回 undefined）不报；通道不支持只留痕一次；
 * - 整栈（真实 bridge + brain，桩 LLM、桩 web_search、桩 wire 台账）：v4（文本通道可用）到点发一句带搜索词的进度 + 任务过程里一行
 *   「主动汇报进度：…」+ wire 备注；v3（不支持）一句不发、只记一行「当前语音通道不支持主动播报」；用户刚问过进度就顺延；
 *   proactiveProgress=off 不挂；
 * - 默认值迁移：旧版默认 off 留下的种子行（version=1）清掉回到新默认 standalone，用户自己改过的保留。
 * 回归 2026-10-15 反馈「大量空白片段 / 后台执行时没有阶段性汇报」：本机 100 个会话里主动进度一句都没发过（默认 off）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import {
  PROACTIVE_FRONT_QUIET_MS,
  PROACTIVE_MIN_GAP_MS,
  PROACTIVE_PROGRESS_FIRST_MS,
  PROACTIVE_PROGRESS_INTERVAL_MS,
  PROACTIVE_QUIET_AFTER_USER_MS,
  ProactiveProgress,
  proactiveStandaloneText,
  type ProactiveLine,
} from '../src/plugins/interaction-bridge/proactive-progress';
import { SqliteService } from '../src/services/sqlite';
import { ConfigService } from '../src/services/config';
import { retireLegacyConfig } from '../src/services/configurable';
import { cleanupHarnesses, createHarness, type Harness } from './delegation-harness';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

// ─────────────────────────────────────────────────────────────
// 节奏器
// ─────────────────────────────────────────────────────────────

function rig(options: { firstDelayMs?: number; intervalMs?: number } = {}) {
  vi.useFakeTimers();
  const clock = { now: 1_000_000 };
  const sent: Array<{ taskId: string; text: string; at: number }> = [];
  const lines = new Map<string, ProactiveLine | undefined | null>();
  const unsupported: string[] = [];
  const state = { canSpeak: true, userVoiceAt: 0, frontAt: 0, supported: true, throws: false };
  const proactive = new ProactiveProgress({
    compose: (taskId) => lines.get(taskId),
    deliver: (taskId, line) => {
      if (state.throws) throw new Error('socket closed');
      if (!state.supported) return false;
      sent.push({ taskId, text: line.text, at: clock.now });
      return true;
    },
    onUnsupported: (taskId) => unsupported.push(taskId),
    canSpeak: () => state.canSpeak,
    lastUserVoiceAt: () => state.userVoiceAt,
    lastFrontInformedAt: () => state.frontAt,
    now: () => clock.now,
    ...options,
  });
  const advance = (ms: number): void => {
    // 按 1 s 步进：定时器回调里读到的 now 与假定时器同步
    for (let left = ms; left > 0; left -= 1_000) {
      const step = Math.min(1_000, left);
      clock.now += step;
      vi.advanceTimersByTime(step);
    }
  };
  const say = (taskId: string, text: string): void => void lines.set(taskId, { text, key: text });
  return { proactive, clock, sent, lines, unsupported, state, advance, say };
}

describe('ProactiveProgress：节奏', () => {
  it('首报 20 s；之后间隔 40 → 60 → 90 → 120 s（每报一次 ×1.5，封顶 3 倍）；内容每次都变', () => {
    const r = rig();
    const start = r.clock.now;
    r.proactive.track('t1', start);
    let step = 0;
    const tick = () => r.say('t1', `第${(step += 1)}步`);
    tick();
    r.advance(PROACTIVE_PROGRESS_FIRST_MS - 1_000);
    expect(r.sent).toHaveLength(0);
    r.advance(1_000);
    expect(r.sent.map((item) => item.at - start)).toEqual([20_000]);
    for (const gap of [40_000, 60_000, 90_000, 120_000, 120_000]) {
      tick();
      r.advance(gap - 1_000);
      const before = r.sent.length;
      r.advance(1_000);
      expect(r.sent.length, `间隔 ${gap}`).toBe(before + 1);
    }
    expect(r.sent.map((item) => (item.at - start) / 1000)).toEqual([20, 60, 120, 210, 330, 450]);
    expect(PROACTIVE_PROGRESS_INTERVAL_MS).toBe(40_000);
  });

  it('内容没变不重复报；沉默满两个间隔照报一句（说明没卡死）；compose 回 undefined（收尾 / 在等用户）不报、过一会再看', () => {
    const r = rig();
    const start = r.clock.now;
    r.proactive.track('t1', start);
    r.say('t1', '正在搜「天气」');
    r.advance(20_000);
    expect(r.sent).toHaveLength(1);
    r.advance(60_000); // 第 2 句本该在 60 s：内容没变，不报
    expect(r.sent).toHaveLength(1);
    r.advance(30_000); // 距上一句 90 s ≥ 2 × 40 s：照报
    expect(r.sent).toHaveLength(2);
    expect(r.sent[1]!.at - start).toBeGreaterThanOrEqual(100_000);
    r.lines.set('t1', undefined); // 收尾中
    r.advance(200_000);
    expect(r.sent).toHaveLength(2);
    r.say('t1', '正在写网页文件');
    r.advance(10_000);
    expect(r.sent).toHaveLength(3);
  });

  it('前台刚听到这个任务的进度（查询回答 / 补报）：从那一刻起顺延一个间隔', () => {
    const r = rig();
    const start = r.clock.now;
    r.proactive.track('t1', start);
    r.say('t1', '正在搜「天气」');
    r.advance(15_000);
    r.proactive.heard('t1');
    r.advance(30_000); // 45 s：首报本在 20 s，但 15 s 时刚答过，要等到 55 s
    expect(r.sent).toHaveLength(0);
    r.advance(10_000);
    expect(r.sent.map((item) => item.at - start)).toEqual([55_000]);
  });

  it('撞车：用户刚出声 / 回路不能说 / 前台刚收到回填时顺延；会话内两个任务的两句至少隔 15 s', () => {
    const r = rig();
    const start = r.clock.now;
    r.proactive.track('a', start);
    r.proactive.track('b', start);
    r.say('a', 'A 在搜');
    r.say('b', 'B 在读');
    r.state.userVoiceAt = start + 19_000;
    r.advance(20_000);
    expect(r.sent).toHaveLength(0); // 用户 1 s 前刚出声
    r.advance(PROACTIVE_QUIET_AFTER_USER_MS);
    expect(r.sent.map((item) => item.taskId)).toEqual(['a']);
    r.advance(PROACTIVE_MIN_GAP_MS - 1_000);
    expect(r.sent).toHaveLength(1);
    r.state.canSpeak = false; // 模型在说
    r.advance(5_000);
    expect(r.sent).toHaveLength(1);
    r.state.canSpeak = true;
    r.state.frontAt = r.clock.now; // 前台刚收到结论回填，多半正在念
    r.advance(PROACTIVE_FRONT_QUIET_MS - 1_000);
    expect(r.sent).toHaveLength(1);
    r.advance(1_000);
    expect(r.sent.map((item) => item.taskId)).toEqual(['a', 'b']);
  });

  it('compose 回 null（任务已不在：终态话题没送到 / 被删）：不再跟踪，也不再重算', () => {
    const r = rig();
    let calls = 0;
    const proactive = new ProactiveProgress({
      compose: () => {
        calls += 1;
        return null;
      },
      deliver: () => true,
      canSpeak: () => true,
      lastUserVoiceAt: () => 0,
      now: () => r.clock.now,
    });
    proactive.track('gone', r.clock.now);
    r.advance(25_000);
    expect(proactive.tracked).toBe(0);
    r.advance(120_000);
    expect(calls).toBe(1);
  });

  it('打断（hush）顺延一个间隔、不忘任务；clearTask 撤一个；clearAll 全撤', () => {
    const r = rig();
    const start = r.clock.now;
    r.proactive.track('t1', start);
    r.proactive.track('t2', start);
    r.say('t1', 'x');
    r.say('t2', 'y');
    r.advance(10_000);
    r.proactive.hush();
    r.advance(30_000);
    expect(r.sent).toHaveLength(0);
    r.proactive.clearTask('t2');
    r.advance(10_000);
    expect(r.sent.map((item) => item.taskId)).toEqual(['t1']);
    expect(r.proactive.tracked).toBe(1);
    r.proactive.clearAll();
    r.say('t1', 'z');
    r.advance(600_000);
    expect(r.sent).toHaveLength(1);
    expect(r.proactive.tracked).toBe(0);
  });

  it('通道不支持（v3）：首报到点只留痕一次、此后不再尝试；发送抛错不算一句，过一会重试', () => {
    const r = rig();
    r.state.supported = false;
    r.proactive.track('v3', r.clock.now);
    r.say('v3', '正在搜');
    r.advance(600_000);
    expect(r.unsupported).toEqual(['v3']);
    expect(r.sent).toHaveLength(0);

    const s = rig();
    s.state.throws = true;
    s.proactive.track('t', s.clock.now);
    s.say('t', '正在搜');
    s.advance(25_000);
    expect(s.sent).toHaveLength(0);
    s.state.throws = false;
    s.advance(10_000);
    expect(s.sent).toHaveLength(1);
  });

  it('文本通道那句：【后台进度】+ 能直接念的进度句 + 口播要求（英文会话用英文要求）', () => {
    expect(proactiveStandaloneText('「查天气」还在办：正在搜「北京 明天 天气」，已用20秒。')).toBe(
      '【后台进度】「查天气」还在办：正在搜「北京 明天 天气」，已用20秒。需要时用一句话简短告诉用户，不要打断用户。',
    );
    expect(proactiveStandaloneText('Still working on it.', 'en')).toBe("【后台进度】Still working on it. If it helps, tell the user in one short sentence; don't interrupt them.");
  });
});

// ─────────────────────────────────────────────────────────────
// 整栈：真实 bridge + brain；桩 LLM / web_search / wire 台账
// ─────────────────────────────────────────────────────────────

/** 起会话：v4=文本通道可用（textChannelSupported 打桩为真、收集 standalone）；v3=默认（不支持）。 */
async function setup(options: { channel: 'v4' | 'v3'; interaction?: Record<string, unknown> }) {
  const sent: string[] = [];
  const wire: Array<Record<string, unknown>> = [];
  const h = await createHarness({
    router: 'fallback',
    beforeSession: (ctx) => {
      // 插件装好之后再改（装之前写的行是 version=1，会被当成旧版种子行清掉——见下面的默认值迁移）
      for (const [key, value] of Object.entries(options.interaction ?? {})) ctx.configCenter.set('interaction', key, value);
      ctx.provide('wireLedger', {
        record: (entry: { payload: Record<string, unknown> }) => wire.push(entry.payload),
        beginGeneration: () => {},
        forgetSessions: () => {},
      } as unknown as Context['wireLedger']);
      if (options.channel === 'v4') {
        Object.defineProperty(ctx.o5, 'textChannelSupported', { get: () => true, configurable: true });
        vi.spyOn(ctx.o5, 'sendStandalone').mockImplementation((text: string) => void sent.push(text));
      }
    },
  });
  // 桩 web_search：一直在搜（不联网），任务停在工具执行阶段
  h.ctx.brain.toolExecutor.register({
    definition: { type: 'function', function: { name: 'web_search', description: 'stub', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
    execute: () => new Promise(() => {}),
  });
  const notes = (type: string) => wire.filter((payload) => payload.type === `bridge.${type}`);
  const controls = (taskId: string) => (h.ctx.brain.messages(taskId, 0) ?? []).filter((m) => m.kind === 'control').map((m) => m.content);
  return { ...h, sent, notes, controls };
}

/** 委派一个查天气任务，让后台调 web_search（桩，一直不返回）。 */
async function searching(h: Harness): Promise<string> {
  h.delegate('tc_main', { message: '帮我查一下明天北京的天气' });
  await vi.waitFor(() => expect(h.llm.pending).toBe(1));
  const task = h.ctx.brain.list()[0]!;
  h.llm.release({ content: '', toolCalls: [{ id: 'bg_search', name: 'web_search', arguments: JSON.stringify({ query: '北京 明天 天气' }) }] });
  await vi.waitFor(() => expect((h.ctx.brain.messages(task.id, 0) ?? []).some((m) => m.kind === 'tool_call')).toBe(true));
  return task.id;
}

describe('主动进度 · 整栈', () => {
  it('默认开启；v4：任务跑满 20 s 发一句带搜索词的进度（≤60 字），任务过程里一行「主动汇报进度：…」+ wire 备注；任务做完即停', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await setup({ channel: 'v4' });
    const taskId = await searching(h);
    vi.advanceTimersByTime(PROACTIVE_PROGRESS_FIRST_MS);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const text = h.sent[0]!;
    expect(text).toMatch(/^【后台进度】「查一下明天北京的天气」还在办：正在搜「北京 明天 天气」，已用2\d秒。需要时用一句话简短告诉用户，不要打断用户。$/u);
    expect(Array.from(text.replace(/需要时.*$/u, '')).length).toBeLessThanOrEqual(60);
    expect(h.controls(taskId)).toContainEqual(expect.stringMatching(/^主动汇报进度：「查一下明天北京的天气」还在办：正在搜「北京 明天 天气」/u));
    expect(h.notes('proactive_progress')).toEqual([expect.objectContaining({ taskId, outcome: 'spoken', line: expect.stringContaining('正在搜「北京 明天 天气」') })]);
    expect(h.notes('standalone_sent')).toContainEqual(expect.objectContaining({ origin: 'progress', taskId }));
    // 内容没变：40 s 后不再说同一句
    vi.advanceTimersByTime(40_000);
    expect(h.sent).toHaveLength(1);
    h.ctx.brain.cancel(taskId, { reason: 'user_stop' });
    vi.advanceTimersByTime(600_000);
    expect(h.sent).toHaveLength(1);
  });

  it('v3（文本通道不支持）：一句 standalone 都不发（红线 §14.8），只在首报到点时记一行「当前语音通道不支持主动播报」（每任务一次）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await setup({ channel: 'v3' });
    const taskId = await searching(h);
    vi.advanceTimersByTime(PROACTIVE_PROGRESS_FIRST_MS);
    await vi.waitFor(() => expect(h.notes('proactive_progress')).toHaveLength(1));
    vi.advanceTimersByTime(300_000);
    expect(h.outbound.some((event) => event.type === 'input.standalone')).toBe(false);
    expect(h.controls(taskId).filter((line) => line.startsWith('主动汇报进度'))).toEqual([
      expect.stringMatching(/^主动汇报进度：当前语音通道不支持主动播报（只能等用户问），仅记录：「查一下明天北京的天气」还在办：正在搜「北京 明天 天气」/u),
    ]);
    expect(h.notes('proactive_progress')).toEqual([expect.objectContaining({ taskId, outcome: 'unsupported' })]);
    // 没有借 tool_result 硬塞：原委派调用仍开着（留给结论）
    expect(h.results().map((result) => result.tool_call_id)).not.toContain('tc_main');
  });

  it('用户 10 s 时刚查过进度（查询形态回填）：主动进度顺延到那次回答后一个间隔，不在 20 s 时重复说', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await setup({ channel: 'v4' });
    const taskId = await searching(h);
    vi.advanceTimersByTime(10_000);
    h.call('delegate_task', 'tc_query', { task_id: taskId });
    expect(h.resultOf('tc_query')).toContain('还在办：正在搜「北京 明天 天气」');
    vi.advanceTimersByTime(20_000);
    expect(h.sent).toHaveLength(0);
    vi.advanceTimersByTime(PROACTIVE_PROGRESS_INTERVAL_MS);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
  });

  it('proactiveProgress=off：不挂节奏器，什么都不发、不记', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await setup({ channel: 'v4', interaction: { proactiveProgress: 'off' } });
    const taskId = await searching(h);
    vi.advanceTimersByTime(300_000);
    expect((h.duplex as unknown as { proactive?: ProactiveProgress }).proactive).toBeUndefined();
    expect(h.sent).toHaveLength(0);
    expect(h.controls(taskId).filter((line) => line.startsWith('主动汇报进度'))).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// 默认值迁移
// ─────────────────────────────────────────────────────────────

describe('interaction.proactiveProgress 默认值迁移', () => {
  async function retired(row: { value: string; version: number }): Promise<{ kept: boolean; warnings: string[] }> {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-proactive-config-'));
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: path.join(directory, 'harness.db') });
    await ctx.start();
    try {
      ctx.sqlite.db
        .prepare('INSERT INTO configs (namespace, key, value_json, version, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('interaction', 'proactiveProgress', JSON.stringify(row.value), row.version, Date.now());
      const service = new ConfigService(ctx.sqlite.db, path.join(directory, 'config.json'));
      const warnings: string[] = [];
      retireLegacyConfig('interaction', service, (message) => warnings.push(message));
      return { kept: service.hasDb('interaction', 'proactiveProgress'), warnings };
    } finally {
      await ctx.stop();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  it('旧版默认 off 留下的种子行（version=1）清掉（随后按新默认 standalone 补种）；用户在设置页改成 off 的（version>1）保留', async () => {
    const seed = await retired({ value: 'off', version: 1 });
    expect(seed.kept).toBe(false);
    expect(seed.warnings).toEqual([expect.stringContaining('interaction.proactiveProgress="off"')]);
    expect((await retired({ value: 'off', version: 3 })).kept).toBe(true);
    expect((await retired({ value: 'standalone', version: 1 })).kept).toBe(true);
  });

  it('新库：默认就是 standalone（只在支持文本通道的会话真正发）', async () => {
    const h = await createHarness({ router: 'fallback' });
    expect(h.ctx.configCenter.get('interaction', 'proactiveProgress')).toBe('standalone');
    expect(h.ctx.configCenter.get('interaction', 'proactiveProgressFirstMs')).toBe(PROACTIVE_PROGRESS_FIRST_MS);
    expect(h.ctx.configCenter.get('interaction', 'proactiveProgressIntervalMs')).toBe(PROACTIVE_PROGRESS_INTERVAL_MS);
  });
});
