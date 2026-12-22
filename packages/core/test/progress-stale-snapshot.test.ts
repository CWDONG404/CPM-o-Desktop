/**
 * 回归（集成树 2026-10-16 浏览器端到端验证，实跑 task_2e97dd5a）：read_web 早已返回、后台在跑下一轮推理时，进度句仍说
 * 「现在在看一个网页，后台说「找到几条结果，我打开中国天气网看详细预报」」，与同一句的「刚看完「北京明天天气预报」」自相矛盾。
 *
 * 根因：brain 每轮开始只把心跳状态切成 thinking（不立即发进度，免得撑爆 128 环形），进度快照要等 30 s 心跳才变，
 * 期间快照还停在上一步 phase=tool / tool=read_web / note=上一步的前导；progressActivityOf 没有未完成调用时回退到快照的工具名，
 * 前导也取了快照里的旧话。修法：快照之后已有工具结果、且快照这一轮没有还在跑的调用 → 按「在分析刚拿到的结果」说，
 * 前导只认属于当前未完成步骤的（progress-report.ts，ProgressActivity.phase）。
 *
 * 四个出口共用同一句，各测一遍：查询形态、路由 query、问进度补报（v4 通知）、主动进度（v4 standalone）。
 * 消息形状照实跑：第 1 轮 web_search（带搜索卡片）、第 2 轮 read_web（带「标题：」行）、第 3 轮推理挂起。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'cordis';
import type { BrainTaskMessage, O5ClientEvent } from '@cpmo/protocol';
import { progressActivityOf } from '../src/plugins/interaction-bridge/progress-report';
import { speakTaskProgress } from '../src/plugins/interaction-bridge/progress-speech';
import { cleanupHarnesses, createHarness, type Harness } from './delegation-harness';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const PAGE = 'http://127.0.0.1:46474/page/%E5%8C%97%E4%BA%AC-forecast';
const STALE_NOTE = '找到几条结果';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanupHarnesses();
});

/** 念给用户的那句不能再说上一步的工具与前导。 */
function expectFresh(line: string | undefined): void {
  expect(line).toContain('刚看完「北京明天天气预报」');
  expect(line).toContain('现在在分析刚拿到的结果');
  expect(line).not.toContain('在看一个网页');
  expect(line).not.toContain(STALE_NOTE);
}

// ─────────────────────────────────────────────────────────────
// 纯函数：实跑 task_2e97dd5a 查进度时刻（seq ≤ 11）的中间消息
// ─────────────────────────────────────────────────────────────

const T = 1_792_086_610_358;
function realRun(): BrainTaskMessage[] {
  const base = { taskId: 'task_2e97dd5a' };
  return [
    { ...base, seq: 1, role: 'assistant', kind: 'assistant', content: '我先搜一下北京明天的天气预报。', iteration: 1, ts: T },
    {
      ...base,
      seq: 2,
      role: 'assistant',
      kind: 'progress',
      content: '第 1/100 轮·正在执行 web_search（已运行 7s）｜我先搜一下北京明天的天气预报。',
      progress: { round: 1, maxRounds: 100, phase: 'tool', tool: 'web_search', note: '我先搜一下北京明天的天气预报。', elapsedMs: 7051, ts: T + 1 },
      iteration: 1,
      ts: T + 1,
    },
    { ...base, seq: 3, role: 'assistant', kind: 'tool_call', content: 'web_search {"query":"北京明天天气预报"}', tool: { name: 'web_search', callId: 'call_stub_1' }, iteration: 1, ts: T + 2 },
    {
      ...base,
      seq: 4,
      role: 'tool',
      kind: 'tool_result',
      content: `[web_search] 搜到 5 条（来源 tavily，外部网页内容未核实，引用附 URL）：\n1. 北京明天天气预报 -- 中国天气网（${PAGE}）：北京明天晴转多云，最高26度。`,
      card: { type: 'list', title: '「北京明天天气预报」搜索结果', rows: [{ title: '北京明天天气预报 -- 中国天气网', subtitle: '北京明天晴转多云', trailing: PAGE }] },
      iteration: 1,
      ts: T + 1_000,
    } as BrainTaskMessage,
    { ...base, seq: 5, role: 'user', kind: 'control', content: '【新管道】call_b_append：改成上海的吧', iteration: 2, ts: T + 1_901 },
    { ...base, seq: 6, role: 'user', kind: 'control', content: '路由：追加到『帮我查一下明天北京的天气』——改条件 / 补充（规则判定，把握 0.90）', iteration: 2, ts: T + 1_902 },
    { ...base, seq: 7, role: 'assistant', kind: 'assistant', content: '找到几条结果，我打开中国天气网看详细预报。', iteration: 2, ts: T + 7_016 },
    {
      ...base,
      seq: 8,
      role: 'assistant',
      kind: 'progress',
      content: '第 2/100 轮·正在执行 read_web（已运行 14s）｜找到几条结果，我打开中国天气网看详细预报。',
      progress: { round: 2, maxRounds: 100, phase: 'tool', tool: 'read_web', note: '找到几条结果，我打开中国天气网看详细预报。', elapsedMs: 14066, ts: T + 7_016 },
      iteration: 2,
      ts: T + 7_016,
    },
    { ...base, seq: 9, role: 'assistant', kind: 'tool_call', content: `read_web {"url":"${PAGE}"}`, tool: { name: 'read_web', callId: 'call_stub_2' }, iteration: 2, ts: T + 7_017 },
    {
      ...base,
      seq: 10,
      role: 'tool',
      kind: 'tool_result',
      content: `[read_web] 已读取 ${PAGE}\n标题：北京明天天气预报 -- 中国天气网\n北京明天晴转多云，最高26度，最低17度。`,
      iteration: 2,
      ts: T + 7_023,
    },
    { ...base, seq: 11, role: 'user', kind: 'control', content: '改成上海的吧（tool_call_id=call_b_append）', iteration: 2, ts: T + 7_024 },
  ];
}

describe('快照落后于消息（纯函数，实跑消息）', () => {
  const createdAt = T - 7_000;
  const queryAt = T + 11_002;
  const lineAt = (messages: BrainTaskMessage[], now: number, options = {}): string => {
    const snapshot = [...messages].reverse().find((message) => message.progress !== undefined)?.progress;
    return speakTaskProgress(
      { request: '帮我查一下明天北京的天气', status: 'running', createdAt, ...(snapshot !== undefined ? { progress: snapshot } : {}), activity: progressActivityOf(messages, snapshot, 'zh') },
      now,
      options,
    );
  };

  it('read_web 已返回、第 3 轮在推理：说「现在在分析刚拿到的结果」，不再说「在看一个网页」与上一步的前导', () => {
    const messages = realRun();
    expect(lineAt(messages, queryAt)).toBe('还在办：已经搜了1次、看了1个网页，刚看完「北京明天天气预报」；现在在分析刚拿到的结果，已用18秒。');
    const snapshot = messages[7]!.progress!;
    expect(progressActivityOf(messages, snapshot, 'zh')).toMatchObject({ phase: 'thinking', running: [] });
    expect(progressActivityOf(messages, snapshot, 'zh').note).toBeUndefined();
    // 主动进度 / 补报的预算（带主题）同样校正
    const notice = lineAt(messages, queryAt, { maxChars: 54, withTopic: true });
    expect(notice).toContain('现在在分析刚拿到的结果');
    expect(notice).not.toContain('在看一个网页');
    expect(notice).not.toContain(STALE_NOTE);
  });

  it('read_web 还没返回（调用开着）：仍说「现在在看一个网页」，前导属于这一步照念', () => {
    const line = lineAt(realRun().slice(0, 9), T + 7_500);
    expect(line).toBe('还在办：搜「北京明天天气预报」找到5条结果；现在在看一个网页，后台说「找到几条结果，我打开中国天气网看详细预报」，已用15秒。');
  });

  it('授权被拒：快照停在「等授权」、之后已有「[已拒绝]」结果 → 按在分析说，不再说「在等你确认」', () => {
    const base = { taskId: 't' };
    const messages: BrainTaskMessage[] = [
      { ...base, seq: 1, role: 'assistant', kind: 'progress', content: '', progress: { round: 1, maxRounds: 100, phase: 'tool', tool: 'shell', elapsedMs: 1_000, ts: T + 1 }, iteration: 1, ts: T + 1 },
      { ...base, seq: 2, role: 'assistant', kind: 'tool_call', content: 'shell {"cmd":"rm -rf /tmp/x"}', tool: { name: 'shell' }, iteration: 1, ts: T + 2 },
      { ...base, seq: 3, role: 'assistant', kind: 'progress', content: '', progress: { round: 1, maxRounds: 100, phase: 'awaiting_auth', tool: 'shell', elapsedMs: 1_500, ts: T + 3 }, iteration: 1, ts: T + 3 },
      { ...base, seq: 4, role: 'tool', kind: 'tool_result', content: '[shell] [已拒绝] 用户拒绝了这次操作', iteration: 1, ts: T + 9_000 },
    ];
    const line = lineAt(messages, T + 10_000);
    expect(line).toContain('现在在分析刚拿到的结果');
    expect(line).not.toContain('在等你');
  });
});

// ─────────────────────────────────────────────────────────────
// 整栈：四个出口（真实 bridge + brain，桩 LLM / web_search / read_web / 录音转写 / wire 台账）
// ─────────────────────────────────────────────────────────────

interface TranscriptLike {
  sessionId: string;
  text: string;
  ts: number;
}

type Standalone = Extract<O5ClientEvent, { type: 'input.standalone' }>;
const standalones = (events: readonly O5ClientEvent[]) => events.filter((event): event is Standalone => event.type === 'input.standalone');

async function setup(options: { v4?: boolean } = {}) {
  const transcripts = new Set<(event: TranscriptLike) => void>();
  const noop = () => {};
  const h = await createHarness({
    router: 'fallback',
    beforeSession: (ctx) => {
      ctx.provide('recording', {
        onUserTranscript: (handler: (event: TranscriptLike) => void) => {
          transcripts.add(handler);
          return () => transcripts.delete(handler);
        },
        feedUserAudio: noop,
        noteUnit: noop,
        endSession: noop,
        endAssistantTurn: noop,
        feedAssistantText: noop,
        feedAssistantAudio: noop,
        flushForHandoff: async () => {},
        drainTranscripts: async () => {},
      } as unknown as Context['recording']);
      ctx.provide('wireLedger', { record: noop, beginGeneration: noop, forgetSessions: noop } as unknown as Context['wireLedger']);
      if (options.v4 === true) {
        ctx.configCenter.set('o5-adapter', 'dialect', 'semantic-v4');
        ctx.configCenter.set('o5-adapter', 'systemRefAudioPath', BUILTIN);
        ctx.configCenter.set('o5-adapter', 'ttsPromptAudioPath', BUILTIN);
        ctx.configCenter.set('o5-adapter', 'standaloneEnabled', true);
      }
    },
  });
  // 桩工具（只在测试里）：结果写法照真工具（web_search 带搜索卡片、read_web 带「标题：」行）
  const object = (properties: Record<string, unknown>) => ({ type: 'object', properties });
  h.ctx.brain.toolExecutor.register({
    definition: { type: 'function', function: { name: 'web_search', description: 'stub', parameters: object({ query: { type: 'string' } }) } },
    execute: async () => ({
      spoken: `搜到 5 条（来源 tavily，外部网页内容未核实，引用附 URL）：\n1. 北京明天天气预报 -- 中国天气网（${PAGE}）：北京明天晴转多云，最高26度。`,
      card: { type: 'list', title: '「北京明天天气预报」搜索结果', rows: [{ title: '北京明天天气预报 -- 中国天气网', subtitle: '北京明天晴转多云', trailing: PAGE }] },
    }),
  });
  h.ctx.brain.toolExecutor.register({
    definition: { type: 'function', function: { name: 'read_web', description: 'stub', parameters: object({ url: { type: 'string' } }) } },
    execute: async () => ({ spoken: `已读取 ${PAGE}\n标题：北京明天天气预报 -- 中国天气网\n北京明天晴转多云，最高26度，最低17度。` }),
  });
  const say = (text: string) => {
    for (const handler of [...transcripts]) handler({ sessionId: h.sessionId, text, ts: Date.now() });
  };
  const controls = (taskId: string) => (h.ctx.brain.messages(taskId, 0) ?? []).filter((m) => m.kind === 'control').map((m) => m.content);
  return { ...h, say, controls };
}

/** 照实跑走到「read_web 已返回、第 3 轮推理挂起」：快照仍停在第 2 轮 read_web。 */
async function readWebThenThinking(h: Harness): Promise<string> {
  h.delegate('tc_main', { message: '帮我查一下明天北京的天气' });
  await vi.waitFor(() => expect(h.llm.pending).toBe(1));
  const task = h.ctx.brain.list()[0]!;
  h.llm.release({ content: '我先搜一下北京明天的天气预报。', toolCalls: [{ id: 'call_stub_1', name: 'web_search', arguments: '{"query":"北京明天天气预报"}' }] });
  await vi.waitFor(() => expect(h.llm.requests).toHaveLength(2));
  h.llm.release({ content: '找到几条结果，我打开中国天气网看详细预报。', toolCalls: [{ id: 'call_stub_2', name: 'read_web', arguments: JSON.stringify({ url: PAGE }) }] });
  await vi.waitFor(() => expect(h.llm.requests).toHaveLength(3));
  // 前提：brain 每轮开始不发进度——快照还停在上一步（这正是要校正的状态）
  expect(h.ctx.brain.latestProgress(task.id)).toMatchObject({ phase: 'tool', tool: 'read_web', note: '找到几条结果，我打开中国天气网看详细预报。' });
  return task.id;
}

describe('快照落后于消息 · 四个出口整栈', () => {
  it('查询形态（delegate_task 只带 task_id）', async () => {
    const h = await setup();
    const taskId = await readWebThenThinking(h);
    h.call('delegate_task', 'tc_query', { task_id: taskId });
    expectFresh(h.resultOf('tc_query'));
    expect(h.controls(taskId)).toContainEqual(expect.stringMatching(/^前台查进度（查询形态）：.*现在在分析刚拿到的结果/u));
  });

  it('路由 query（「进度怎么样了」规则判成查进度）', async () => {
    const h = await setup();
    const taskId = await readWebThenThinking(h);
    h.delegate('tc_ask', { message: '进度怎么样了' });
    await vi.waitFor(() => expect(h.resultOf('tc_ask')).toBeDefined());
    expectFresh(h.resultOf('tc_ask'));
    expect(h.controls(taskId)).toContainEqual(expect.stringMatching(/^前台查进度（路由判定）：.*现在在分析刚拿到的结果/u));
  });

  it('问进度补报（v4：前台 4 s 没查 → 通知）', async () => {
    const h = await setup({ v4: true });
    await readWebThenThinking(h);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(Date.now() + 5_000); // 拨过委派调用的回看窗
    h.say('进度怎么样了');
    vi.advanceTimersByTime(4_000);
    const notice = standalones(h.outbound).find((event) => event.origin === 'notice');
    expect(notice?.text).toMatch(/^【后台进度】还在办：/u);
    expectFresh(notice?.text);
  });

  it('主动进度（v4 standalone：任务跑满 20 s）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const h = await setup({ v4: true });
    await readWebThenThinking(h);
    vi.advanceTimersByTime(20_000);
    await vi.waitFor(() => expect(standalones(h.outbound).some((event) => event.origin === 'progress')).toBe(true));
    const progress = standalones(h.outbound).find((event) => event.origin === 'progress')!;
    expect(progress.text).toMatch(/^【后台进度】/u);
    expect(progress.text).toContain('现在在分析刚拿到的结果');
    expect(progress.text).not.toContain('在看一个网页');
    expect(progress.text).not.toContain(STALE_NOTE);
  });
});
