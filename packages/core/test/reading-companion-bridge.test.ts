/**
 * 浏览器伴读的前台工具（interaction-bridge × page_read / page_highlight / page_tour，docs/reading-companion.md §4）：
 * - 纯逻辑：PlaybackEstimator（垫量 / 接续 / 清零）、翻页闸门（双次确认、上限、0 = 不等、取消）、参数解析、page_read 压缩；
 * - 真 bridge 回路（假伴读插件）：默认关不进工具面、误调回「已停用」；打开后 page_read 压成编号清单；插件关着回 disabled；
 *   高亮前等口播播完（打断清零、pageTurnWaitMaxMs=0 不等）；start 不带编号用后台备好的剧本；
 *   用户点气泡：通道可用（v4 + standalone）时注入一句、模型下次 next 正常翻；通道不可用时不注入、模型下次 next 被告知「用户已经翻到第 N 步」不多翻；
 *   「知道了」不注入；回过「没连上」后扩展重连 → 补一句纠正。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import {
  OUTPUT_SAMPLE_RATE,
  type InteractionServerMessage,
  type O5ClientEvent,
  type ReadingCompanionAction,
  type ReadingCompanionEvent,
  type ReadingCompanionTourStep,
} from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';
import { pcm16ToFloat32Base64 } from '../src/plugins/o5-adapter/pcm';
import {
  PAGE_READ_MAX_BYTES,
  PlaybackEstimator,
  formatPageRead,
  parseBlockId,
  parseBlockList,
  userTourStepNotice,
  waitForSpeechDrained,
} from '../src/plugins/interaction-bridge/reading-companion-tools';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const V4 = { dialect: 'semantic-v4', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN, standaloneEnabled: true };
const contexts: Context[] = [];
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

class CodedError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** 假伴读插件：记下每条命令，带一个最小导览状态机。 */
class FakeCompanion {
  enabled = true;
  config = { pageTurnWaitMaxMs: 45_000 };
  readonly calls: Array<{ action: ReadingCompanionAction; args: Record<string, unknown>; at: number }> = [];
  private readonly listeners = new Set<(event: ReadingCompanionEvent) => void>();
  prepared: ReadingCompanionTourStep[] | undefined;
  failWith: string | undefined;
  tour = { active: false, index: 0, total: 0 };

  async request<T>(action: ReadingCompanionAction, args: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ action, args, at: Date.now() });
    if (this.failWith !== undefined) throw new CodedError(this.failWith);
    return this.reply(action, args) as T;
  }

  private reply(action: ReadingCompanionAction, args: Record<string, unknown>): unknown {
    const state = () => ({ active: this.tour.active, index: this.tour.index, total: this.tour.total, block: this.tour.index + 10, note: `第${this.tour.index + 1}段` });
    switch (action) {
      case 'page_read':
        return {
          title: '一篇长文',
          url: 'https://example.com/a',
          blocks: [
            { block: 3, heading: '引言', text: '引言：这里讲为什么要做这件事' },
            { block: 5, heading: '', text: '第二部分的正文开头' },
          ],
          paragraphs: 42,
        };
      case 'highlight':
        this.tour.active = false;
        return { block: args.block };
      case 'tour':
        this.tour = { active: true, index: 0, total: Math.max(1, (args.steps as unknown[]).length || 3) };
        return state();
      case 'tour_state':
        return this.tour.active ? state() : { active: false };
      case 'tour_control': {
        if (args.action === 'end') {
          this.tour.active = false;
          return { active: false, ended: true };
        }
        if (args.action === 'next') this.tour.index = Math.min(this.tour.index + 1, this.tour.total - 1);
        if (args.action === 'prev') this.tour.index = Math.max(this.tour.index - 1, 0);
        return state();
      }
      default:
        return { ok: true };
    }
  }

  onEvent(listener: (event: ReadingCompanionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: ReadingCompanionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  takePreparedTour(): ReadingCompanionTourStep[] | undefined {
    const prepared = this.prepared;
    this.prepared = undefined;
    return prepared;
  }

  actions(): ReadingCompanionAction[] {
    return this.calls.map((call) => call.action);
  }
}

interface Harness {
  ctx: Context;
  fake: FakeCompanion;
  messages: InteractionServerMessage[];
  outbound: O5ClientEvent[];
  duplex: ReturnType<Context['interactionBridge']['createDuplex']>;
}

async function createHarness(
  options: { o5?: Record<string, unknown>; interaction?: Record<string, unknown>; companion?: boolean; enabled?: boolean } = {},
): Promise<Harness> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://o5.invalid/e/demo/v1/realtime?mode=audio');
  if (options.enabled !== false) ctx.configCenter.set('o5-adapter', 'readingCompanionEnabled', true);
  for (const [key, value] of Object.entries(options.o5 ?? {})) ctx.configCenter.set('o5-adapter', key, value);
  ctx.configCenter.set('interaction', 'sessionOpenerEnabled', false);
  // 垫量关掉：闸门时长 = 纯音频时长，测试好算
  ctx.configCenter.set('interaction', 'playbackPrerollEnabled', false);
  for (const [key, value] of Object.entries(options.interaction ?? {})) ctx.configCenter.set('interaction', key, value);
  const fake = new FakeCompanion();
  if (options.companion !== false) ctx.provide('readingCompanion', fake as never);
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await tick();
  await tick();
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
  ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-1' });
  await tick();
  return { ctx, fake, messages, outbound, duplex };
}

function call(ctx: Context, id: string, name: string, args: unknown = {}): void {
  ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name, args_raw: JSON.stringify(args) });
}

function resultOf(outbound: O5ClientEvent[], id: string): string | undefined {
  const event = outbound.find((item) => item.type === 'input.tool_result' && item.tool_call_id === id) as
    | Extract<O5ClientEvent, { type: 'input.tool_result' }>
    | undefined;
  if (event === undefined) return undefined;
  return typeof event.result === 'string' ? event.result : JSON.stringify(event.result);
}

async function result(h: Harness, id: string): Promise<Record<string, unknown>> {
  await waitFor(() => resultOf(h.outbound, id) !== undefined);
  return JSON.parse(resultOf(h.outbound, id)!) as Record<string, unknown>;
}

const standalones = (events: readonly O5ClientEvent[]) =>
  events.filter((event): event is Extract<O5ClientEvent, { type: 'input.standalone' }> => event.type === 'input.standalone');

/** 下发 ms 毫秒的口播音频（24 kHz）。 */
function speak(ctx: Context, ms: number): void {
  const pcm = new Uint8Array(Math.round((OUTPUT_SAMPLE_RATE * ms) / 1_000) * 2);
  ctx.o5.handleServerEvent({ type: 'response.spoken.delta', text: '好的，', audio: pcm16ToFloat32Base64(pcm) });
}

describe('伴读前台工具：纯逻辑', () => {
  it('PlaybackEstimator：新一段先垫、接续排在尾巴后、短断流立即续、清零', () => {
    const estimator = new PlaybackEstimator(500);
    estimator.noteAudio(24_000, 24_000, 1_000); // 1 s，新一段：1500 开播 → 2500 播完
    expect(estimator.remainingMs(1_000)).toBe(1_500);
    estimator.noteAudio(12_000, 24_000, 1_200); // 接在尾巴后：+500 → 3000
    expect(estimator.remainingMs(1_200)).toBe(1_800);
    estimator.noteAudio(2_400, 24_000, 3_300); // 尾巴刚过 300 ms（< 0.5 s 空档）：同一段的断流，立即续播
    expect(estimator.remainingMs(3_300)).toBe(100);
    estimator.noteAudio(2_400, 24_000, 5_000); // 空档 > 0.5 s：新一段，再垫 500
    expect(estimator.remainingMs(5_000)).toBe(600);
    estimator.clear();
    expect(estimator.remainingMs(5_000)).toBe(0);
  });

  it('waitForSpeechDrained：连续两次空闲才放行；没播完按剩余时长睡；上限到了放行；0 = 不等；取消即停', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      now += ms;
    };
    let endAt = 2_000;
    const remaining = () => Math.max(0, endAt - now);
    await expect(waitForSpeechDrained(remaining, { maxWaitMs: 45_000, now: () => now, sleep })).resolves.toBe('drained');
    expect(sleeps).toEqual([1_500, 500, 300]);
    expect(now).toBe(2_300);
    // 一直在说：到上限放行
    now = 0;
    endAt = 999_999;
    await expect(waitForSpeechDrained(remaining, { maxWaitMs: 3_000, now: () => now, sleep })).resolves.toBe('timeout');
    expect(now).toBe(3_000);
    await expect(waitForSpeechDrained(remaining, { maxWaitMs: 0, now: () => now, sleep })).resolves.toBe('skipped');
    const controller = new AbortController();
    controller.abort();
    await expect(waitForSpeechDrained(remaining, { maxWaitMs: 3_000, now: () => now, sleep, signal: controller.signal })).resolves.toBe('aborted');
  });

  it('参数解析：编号只认正整数；blocks 列表去重、丢坏值、全角逗号也认', () => {
    expect(parseBlockId(3)).toBe(3);
    expect(parseBlockId(' 7 ')).toBe(7);
    expect(parseBlockId(0)).toBeUndefined();
    expect(parseBlockId(2.5)).toBeUndefined();
    expect(parseBlockId('a')).toBeUndefined();
    expect(parseBlockList('2,5, 7，5、x')).toEqual([2, 5, 7]);
    expect(parseBlockList([1, '2', -1])).toEqual([1, 2]);
    expect(parseBlockList(undefined)).toEqual([]);
  });

  it('page_read 压缩：≤12 块、每块一行编号标签、字节预算内', () => {
    const blocks = Array.from({ length: 20 }, (_, i) => ({ block: i + 1, heading: `第${i + 1}节`.repeat(3), text: '很长的正文'.repeat(30) }));
    const outcome = formatPageRead({ title: '标题', url: 'https://x.example', blocks, paragraphs: 120 });
    const body = JSON.parse(outcome.result) as { blocks: string[]; paragraphs: number };
    expect(body.blocks.length).toBeLessThanOrEqual(12);
    expect(body.blocks[0]).toMatch(/^1\. 第1节/);
    expect(body.paragraphs).toBe(120);
    expect(Buffer.byteLength(outcome.result)).toBeLessThanOrEqual(PAGE_READ_MAX_BYTES);
  });

  it('用户翻页注入句 ≤60 字（前台通知器上限）', () => {
    expect(Array.from(userTourStepNotice(2, 5, '这一段讲的是一个非常非常长的标题内容'.repeat(3))).length).toBeLessThanOrEqual(60);
  });
});

describe('伴读前台工具：bridge 回路', () => {
  it('默认关：不进工具面，误调回「已停用」、不碰扩展', async () => {
    const h = await createHarness({ enabled: false });
    const init = h.ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
    const names = init.system.tools.map((tool) => tool.function.name);
    for (const name of ['page_read', 'page_highlight', 'page_tour']) expect(names).not.toContain(name);
    call(h.ctx, 'tc_off', 'page_read');
    await waitFor(() => resultOf(h.outbound, 'tc_off') !== undefined);
    expect(resultOf(h.outbound, 'tc_off')).toContain('[已停用]');
    expect(h.fake.calls).toEqual([]);
  });

  it('打开：三件进工具面；page_read 压成编号清单；插件关着回 disabled；没连上回 not_connected 并指路', async () => {
    const h = await createHarness();
    const init = h.ctx.o5.buildInit({ taskPrompt: 'test', tools: bridgePlugin.FOREGROUND_TOOLS });
    expect(init.system.tools.map((tool) => tool.function.name)).toEqual(expect.arrayContaining(['page_read', 'page_highlight', 'page_tour']));
    call(h.ctx, 'tc_read', 'page_read');
    const read = await result(h, 'tc_read');
    expect(read).toMatchObject({ status: 'ok', title: '一篇长文', paragraphs: 42, blocks: ['3. 引言：这里讲为什么要做这件事', '5. 第二部分的正文开头'] });
    h.fake.enabled = false;
    call(h.ctx, 'tc_disabled', 'page_read');
    expect(await result(h, 'tc_disabled')).toMatchObject({ status: 'failed', reason: 'disabled' });
    h.fake.enabled = true;
    h.fake.failWith = 'not_connected';
    call(h.ctx, 'tc_nc', 'page_read');
    const failed = await result(h, 'tc_nc');
    expect(failed).toMatchObject({ status: 'failed', reason: 'not_connected' });
    expect(String(failed.message)).toContain('导出扩展');
  });

  it('伴读插件没装载：回 disabled，不炸', async () => {
    const h = await createHarness({ companion: false });
    call(h.ctx, 'tc_none', 'page_highlight', { block: 3, note: 'x' });
    expect(await result(h, 'tc_none')).toMatchObject({ status: 'failed', reason: 'disabled' });
  });

  it('翻页闸门：高亮等上一段口播播完；打断清零立即放行；pageTurnWaitMaxMs=0 不等', async () => {
    const h = await createHarness();
    speak(h.ctx, 800);
    const startedAt = Date.now();
    call(h.ctx, 'tc_hl', 'page_highlight', { block: 3, note: '看这里' });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.fake.actions()).not.toContain('highlight');
    const highlighted = await result(h, 'tc_hl');
    expect(highlighted).toMatchObject({ status: 'highlighted', block: 3 });
    const highlightAt = h.fake.calls.find((item) => item.action === 'highlight')!.at;
    expect(highlightAt - startedAt).toBeGreaterThanOrEqual(750);
    expect(h.fake.calls.find((item) => item.action === 'highlight')!.args).toEqual({ block: 3, note: '看这里' });

    // 打断：浏览器清了播放队列，闸门立刻放行（不再等那 5 秒）
    speak(h.ctx, 5_000);
    const second = Date.now();
    call(h.ctx, 'tc_hl2', 'page_highlight', { block: 5, note: 'x' });
    await tick();
    h.duplex.handleClientMessage({ type: 'control', action: 'interrupt' });
    await result(h, 'tc_hl2');
    expect(Date.now() - second).toBeLessThan(2_000);

    // 0 = 不等
    h.fake.config.pageTurnWaitMaxMs = 0;
    speak(h.ctx, 5_000);
    const third = Date.now();
    call(h.ctx, 'tc_hl3', 'page_highlight', { block: 5, note: 'x' });
    await result(h, 'tc_hl3');
    expect(Date.now() - third).toBeLessThan(500);
  });

  it('page_tour：start 不带编号用后台备好的剧本；带编号用编号；坏 action 回参数错误；end 收尾', async () => {
    const h = await createHarness();
    h.fake.prepared = [
      { block: 4, note: '先看背景' },
      { block: 6, note: '再看结论' },
    ];
    call(h.ctx, 'tc_start', 'page_tour', { action: 'start' });
    expect(await result(h, 'tc_start')).toMatchObject({ status: 'started', step: 1, total: 2 });
    expect(h.fake.calls.find((item) => item.action === 'tour')!.args).toEqual({ steps: [{ block: 4, note: '先看背景' }, { block: 6, note: '再看结论' }], start: 0 });
    call(h.ctx, 'tc_start2', 'page_tour', { action: 'start', blocks: '2, 5' });
    await result(h, 'tc_start2');
    expect(h.fake.calls.filter((item) => item.action === 'tour')[1]!.args).toEqual({ steps: [{ block: 2 }, { block: 5 }], start: 0 });
    call(h.ctx, 'tc_bad', 'page_tour', { action: 'jump' });
    expect(await result(h, 'tc_bad')).toMatchObject({ status: 'failed', reason: 'bad_args' });
    call(h.ctx, 'tc_end', 'page_tour', { action: 'end' });
    expect(await result(h, 'tc_end')).toMatchObject({ status: 'ended' });
    call(h.ctx, 'tc_after', 'page_tour', { action: 'next' });
    expect(await result(h, 'tc_after')).toMatchObject({ status: 'failed', reason: 'no_tour' });
  });

  it('通道不可用（v3）：用户点下一步不注入；模型下次 next 被告知「用户已经翻到第 N 步」、不多翻，再 next 才翻', async () => {
    const h = await createHarness();
    call(h.ctx, 'tc_t', 'page_tour', { action: 'start', blocks: '1,2,3' });
    await result(h, 'tc_t');
    // 用户在网页上点了「下一步」：扩展本地翻页并回发事件
    h.fake.tour.index = 1;
    h.fake.emit({ name: 'tour_step', index: 1, total: 3, block: 11, note: '第2段' });
    await tick();
    expect(standalones(h.outbound)).toEqual([]);
    call(h.ctx, 'tc_n1', 'page_tour', { action: 'next' });
    expect(await result(h, 'tc_n1')).toMatchObject({ status: 'user_moved', step: 2, total: 3 });
    expect(h.fake.calls.filter((item) => item.action === 'tour_control')).toEqual([]);
    call(h.ctx, 'tc_n2', 'page_tour', { action: 'next' });
    expect(await result(h, 'tc_n2')).toMatchObject({ status: 'moved', step: 3 });
    call(h.ctx, 'tc_n3', 'page_tour', { action: 'next' });
    expect(await result(h, 'tc_n3')).toMatchObject({ status: 'last_step', step: 3 });
  });

  it('通道可用（v4 + standalone）：用户点下一步注入一句、模型下次 next 正常翻；「知道了」不注入；1.2 s 内连点只注入一次', async () => {
    const h = await createHarness({ o5: V4 });
    expect(h.ctx.o5.textChannelSupported).toBe(true);
    call(h.ctx, 'tc_t', 'page_tour', { action: 'start', blocks: '1,2,3' });
    await waitFor(() => h.fake.actions().includes('tour'));
    await waitFor(() => h.outbound.some((event) => event.type === 'input.tool_result'));
    h.fake.tour.index = 1;
    h.fake.emit({ name: 'tour_step', index: 1, total: 3, block: 11, note: '第2段' });
    await waitFor(() => standalones(h.outbound).length > 0);
    expect(standalones(h.outbound)[0]).toMatchObject({ origin: 'notice' });
    expect(standalones(h.outbound)[0]!.text).toContain('第 2/3 步');
    h.fake.emit({ name: 'tour_step', index: 2, total: 3, note: '第3段' });
    h.fake.emit({ name: 'highlight_ack' });
    await tick();
    await tick();
    expect(standalones(h.outbound)).toHaveLength(1);
    // 注入送达：模型知道用户在第 2 步，讲完后 next 正常翻到第 3 步（不当作「用户自己翻过」）
    h.fake.tour.index = 1;
    call(h.ctx, 'tc_next', 'page_tour', { action: 'next' });
    await waitFor(() => h.fake.actions().includes('tour_control'));
    expect(h.fake.calls.find((item) => item.action === 'tour_control')!.args).toEqual({ action: 'next' });
  });

  it('回过「扩展没连上」后扩展重连：补一句纠正（只一次）；没回过就不说', async () => {
    const h = await createHarness({ o5: V4 });
    h.fake.emit({ name: 'connected', browser: 'Chrome' });
    await tick();
    expect(standalones(h.outbound)).toEqual([]);
    h.fake.failWith = 'reconnecting';
    call(h.ctx, 'tc_nc', 'page_read');
    await waitFor(() => h.fake.calls.length > 0);
    await waitFor(() => h.outbound.some((event) => event.type === 'input.tool_result'));
    h.fake.failWith = undefined;
    h.fake.emit({ name: 'connected', browser: 'Chrome' });
    await waitFor(() => standalones(h.outbound).length > 0);
    expect(standalones(h.outbound)[0]!.text).toContain('已经连上');
    h.fake.emit({ name: 'connected', browser: 'Chrome' });
    await tick();
    expect(standalones(h.outbound)).toHaveLength(1);
  });

  it('页面跳转过：下一次结果附提示，page_read 后清掉', async () => {
    const h = await createHarness();
    h.fake.emit({ name: 'page_changed', url: 'https://example.com/b' });
    call(h.ctx, 'tc_hl', 'page_highlight', { block: 3, note: 'x' });
    expect(await result(h, 'tc_hl')).toHaveProperty('page_changed');
    call(h.ctx, 'tc_read', 'page_read');
    expect(await result(h, 'tc_read')).not.toHaveProperty('page_changed');
    call(h.ctx, 'tc_hl2', 'page_highlight', { block: 3, note: 'x' });
    expect(await result(h, 'tc_hl2')).not.toHaveProperty('page_changed');
  });
});
