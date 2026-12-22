/**
 * 会话切换 · 编排状态机（假 host / 假策略 / 假时间线 / 假落库）：
 * ratio 触发 → compressing → ready → 等稳定边界 → cutover 参数与记录；等委派与放宽；text 失败降级 recent；
 * 强制路径（阻塞帧、到点中止压缩用 recent 立刻切、忽略边界）；手动触发；cutover 抛错 → failed 记录与帧、保留 carryover；
 * idle 用量帧节流；dispose 后不再动作。
 */
import { describe, expect, it } from 'vitest';
import type { RotationBoundarySnapshot, RotationHost, RotationTrigger, SessionRotationMessage, SessionRotationRecord } from '@cpmo/protocol';
import { RotationOrchestrator } from '../src/plugins/session-rotation/orchestrator';
import { rotationConfigSpec, type RotationConfig } from '../src/plugins/session-rotation/spec';
import { RecentStrategy } from '../src/plugins/session-rotation/strategies/recent';
import type { CompressInput, CompressOutput, MemoryStrategy, StructuredMemory, Timeline } from '../src/plugins/session-rotation/strategies/types';
import type { NewRotationRecord } from '../src/plugins/session-rotation/store';
import type { TimelineRange } from '../src/plugins/session-rotation/timeline';
import { UsageMeter } from '../src/plugins/session-rotation/usage-meter';

const UNIT = { type: 'input.append', input_id: 'unit_001', input: { audio: 'AAAA', input_id: 'unit_001' } } as const;

const MEMORY: StructuredMemory = {
  summary: '聊了周末出行。',
  events: [{ id: 'g1-e1', generation: 1, title: '出行', content: '用户：周六去杭州', startSec: 10, endSec: 20, quotes: ['周六'] }],
  preferences: ['靠窗'],
  commitments: [],
  openTopics: [],
};

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 可控的 text 策略替身：gate 不放行就一直压缩中；fail 时抛错。 */
class GatedTextStrategy implements MemoryStrategy {
  readonly name = 'text' as const;
  inputs: CompressInput[] = [];
  release: (() => void) | undefined;
  fail = false;
  async compress(input: CompressInput): Promise<CompressOutput> {
    this.inputs.push(input);
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
    if (input.signal?.aborted === true) throw new Error('aborted');
    if (this.fail) throw new Error('模型 503');
    return { memory: MEMORY, model: 'qwen-test' };
  }
}

interface Harness {
  orchestrator: RotationOrchestrator;
  meter: UsageMeter;
  host: RotationHost;
  snapshot: RotationBoundarySnapshot;
  frames: SessionRotationMessage[];
  cutovers: Array<{ carryover: string; trigger: RotationTrigger; mediaMode?: 'audio' | 'video' }>;
  records: NewRotationRecord[];
  reads: TimelineRange[];
  text: GatedTextStrategy;
  clock: { now: number };
  cfg: RotationConfig;
  failCutover: { value: boolean };
}

function harness(over: Partial<RotationConfig> = {}, options: { pollMs?: number } = {}): Harness {
  const clock = { now: 1_700_000_000_000 };
  const cfg: RotationConfig = { ...rotationConfigSpec.defaults, enabled: true, contextTokens: 1_000, idleMs: 10, ...over };
  const frames: SessionRotationMessage[] = [];
  const cutovers: Array<{ carryover: string; trigger: RotationTrigger; mediaMode?: 'audio' | 'video' }> = [];
  const records: NewRotationRecord[] = [];
  const reads: TimelineRange[] = [];
  const failCutover = { value: false };
  let generation = 1;
  const snapshot: RotationBoundarySnapshot = {
    aiSpeaking: false,
    pendingToolCall: false,
    openToolCalls: 0,
    pendingForegroundToolCall: false,
    runningDelegations: [],
    lastUserSpeechAt: null,
    lastUserInputAt: null,
    backendReady: true,
    lastUnitIndex: 42,
  };
  const host: RotationHost = {
    sessionId: 'sess_1',
    mediaMode: 'audio',
    startedAt: clock.now - 60_000,
    generation: () => generation,
    snapshot: () => snapshot,
    cutover: async (carryover, opts) => {
      cutovers.push({ carryover, trigger: opts.trigger, ...(opts.mediaMode !== undefined ? { mediaMode: opts.mediaMode } : {}) });
      await tick();
      if (failCutover.value) throw new Error('B 连不上');
      generation += 1;
      return { generation, initChars: 160, latencyMs: 1_200 };
    },
    emit: (frame) => frames.push(frame),
  };
  const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', now: () => clock.now });
  const text = new GatedTextStrategy();
  const orchestrator = new RotationOrchestrator({
    host,
    config: () => cfg,
    meter,
    strategies: { text, recent: new RecentStrategy() },
    readTimeline: (range): Timeline => {
      reads.push(range);
      return { lines: [{ ts: range.toTs, kind: 'assistant', text: range.afterTranscriptId !== undefined ? '切点之后的一句' : '窗口里的一句' }], userLines: 1, lastTranscriptId: (range.afterTranscriptId ?? 0) + 3 };
    },
    drain: async () => undefined,
    store: { insert: (record) => { records.push(record); return { ...record, id: 'rot_x', createdAt: clock.now } as SessionRotationRecord; } },
    trace: () => undefined,
    now: () => clock.now,
    pollMs: options.pollMs ?? 5,
  });
  return { orchestrator, meter, host, snapshot, frames, cutovers, records, reads, text, clock, cfg, failCutover };
}

/** 喂 n 个音频 unit（每个 20 token）。 */
function feed(h: Harness, n: number): void {
  for (let i = 0; i < n; i += 1) h.meter.observeOutbound(UNIT);
}
const phases = (h: Harness) => h.frames.map((frame) => frame.phase);

describe('编排状态机', () => {
  it('ratio 触发：armed → compressing → ready → 稳定边界 → cutover 带记忆 + 最近原文，记录与帧齐全，计量换代', async () => {
    const h = harness();
    feed(h, 40); // 800 / 1000 = 0.8
    expect(h.orchestrator.currentPhase).toBe('compressing');
    expect(phases(h)).toEqual(['idle', 'armed', 'compressing']);
    expect(h.text.inputs[0]).toMatchObject({ sessionId: 'sess_1', generation: 1, windowFromTs: h.host.startedAt, windowToTs: h.clock.now, trigger: 'ratio', maxEvents: 8 });
    expect(h.text.inputs[0]?.previous).toBeUndefined();
    expect(h.reads[0]).toEqual({ sessionId: 'sess_1', fromTs: h.host.startedAt, toTs: h.clock.now });
    // 用户刚说过话 → 不是稳定边界
    h.snapshot.lastUserSpeechAt = h.clock.now;
    h.text.release?.();
    await waitFor(() => h.orchestrator.currentPhase === 'ready');
    expect(h.frames.at(-1)).toMatchObject({ phase: 'ready', blocking: false, strategy: 'text', trigger: 'ratio', generation: 1 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(0);
    h.snapshot.lastUserSpeechAt = h.clock.now - 5_000;
    await waitFor(() => h.records.length === 1);
    expect(h.cutovers).toHaveLength(1);
    expect(h.cutovers[0]?.trigger).toBe('ratio');
    expect(h.cutovers[0]?.carryover).toContain('总览：聊了周末出行。');
    expect(h.cutovers[0]?.carryover).toContain('【00:10-00:20】出行：用户：周六去杭州（原话：「周六」）');
    expect(h.cutovers[0]?.carryover).toContain('- [01:00] 你：切点之后的一句');
    expect(h.reads[1]).toEqual({ sessionId: 'sess_1', fromTs: h.clock.now + 1, toTs: h.clock.now, afterTranscriptId: 3 });
    expect(h.records[0]).toMatchObject({ outcome: 'switched', strategy: 'text', trigger: 'ratio', fromGeneration: 1, toGeneration: 2, model: 'qwen-test', cutUnitIndex: 42, cutoverMs: 1_200, transcriptMissing: false, contextTokens: 1_000 });
    expect(h.records[0]?.ratioAtTrigger).toBeCloseTo(0.8, 5);
    expect(h.records[0]?.tokensEstAtTrigger).toBe(800);
    expect(JSON.parse(h.records[0]?.trace ?? '[]')).toHaveLength(1);
    expect(phases(h).slice(-2)).toEqual(['cutting', 'switched']);
    expect(h.frames.at(-2)).toMatchObject({ phase: 'cutting', blocking: true });
    expect(h.frames.at(-1)).toMatchObject({ phase: 'switched', generation: 2, latencyMs: 1_200, memoryChars: h.records[0]?.memoryChars, deltaChars: h.records[0]?.deltaChars, blocking: false });
    expect(h.orchestrator.currentPhase).toBe('idle');
    expect(h.meter.snapshot()).toMatchObject({ generation: 2, tokens: 100 }); // 160 字 / 1.6
    expect(h.orchestrator.status()).toMatchObject({ generation: 2, phase: 'idle', tokensEst: 100, lastSwitchAt: h.clock.now });

    // 第二轮：窗口从上次切点起、转写游标接着读；上一代记忆进压缩输入
    feed(h, 35); // 100 + 700 = 800
    expect(h.orchestrator.currentPhase).toBe('compressing');
    expect(h.text.inputs[1]?.previous).toEqual(MEMORY);
    expect(h.reads[2]).toEqual({ sessionId: 'sess_1', fromTs: h.clock.now, toTs: h.clock.now, afterTranscriptId: 3 });
  });

  it('等后台任务：有运行中委派不切；超过最长等待后放宽并把任务写进后台任务段', async () => {
    const h = harness({ maxWaitBoundarySec: 30 });
    h.snapshot.runningDelegations = [{ taskId: 'task_1', toolCallId: 'tc1', summary: '查机票', startedAt: h.clock.now - 30_000 }];
    feed(h, 40);
    h.text.release?.();
    await waitFor(() => h.orchestrator.currentPhase === 'ready');
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(h.cutovers).toHaveLength(0);
    h.clock.now += 31_000; // ready 之后超过 maxWaitBoundarySec → 放宽委派条件
    // 记录在 cutover 返回之后才落（host.cutover 里还有一个 tick）：等记录而不是等 cutover 被调用，否则全量并行跑时会抢在落库前断言
    await waitFor(() => h.records.length === 1);
    expect(h.cutovers).toHaveLength(1);
    expect(h.cutovers[0]?.carryover).toContain('[后台任务] 进行中：\n- #task_1 查机票（00:30 发起，仍在进行）');
    expect(h.records[0]?.tasksText).toContain('#task_1');
    const relaxed = harness({ waitDelegations: false });
    relaxed.snapshot.runningDelegations = [{ taskId: 'task_2', toolCallId: 'tc2', summary: '另一个', startedAt: relaxed.clock.now }];
    feed(relaxed, 40);
    relaxed.text.release?.();
    await waitFor(() => relaxed.cutovers.length === 1);
  });

  it('AI 在说话 / 有未闭合 tool_call / 后端未就绪都不是边界', async () => {
    const h = harness();
    h.snapshot.aiSpeaking = true;
    feed(h, 40);
    h.text.release?.();
    await waitFor(() => h.orchestrator.currentPhase === 'ready');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(0);
    h.snapshot.aiSpeaking = false;
    h.snapshot.pendingToolCall = true;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(0);
    h.snapshot.pendingToolCall = false;
    h.snapshot.backendReady = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(0);
    h.snapshot.backendReady = true;
    await waitFor(() => h.cutovers.length === 1);
  });

  it('text 压缩失败 → 降级 recent：记录 strategy=recent、model 空，carryover 只有最近原文', async () => {
    const h = harness();
    h.text.fail = true;
    feed(h, 40);
    h.text.release?.();
    await waitFor(() => h.records.length === 1);
    expect(h.records[0]).toMatchObject({ outcome: 'switched', strategy: 'recent', model: '' });
    expect(h.cutovers[0]?.carryover).not.toContain('总览');
    expect(h.cutovers[0]?.carryover).toContain('[最近对话原文]');
    expect(h.frames.find((frame) => frame.phase === 'ready')).toMatchObject({ strategy: 'recent' });
  });

  it('强制路径：到强制阈值发阻塞帧；等不到压缩就中止它、用 recent 立刻切，忽略边界', async () => {
    const h = harness({ forceWaitSec: 0 });
    h.snapshot.aiSpeaking = true; // 不是边界，但强制切不等
    feed(h, 46); // 920 / 1000 = 0.92
    expect(h.frames.some((frame) => frame.phase === 'compressing' && frame.blocking && frame.trigger === 'force')).toBe(true);
    await waitFor(() => h.records.length === 1);
    expect(h.cutovers[0]?.trigger).toBe('force');
    expect(h.records[0]).toMatchObject({ outcome: 'switched', trigger: 'force', strategy: 'recent' });
    expect(h.text.inputs[0]?.signal?.aborted).toBe(true);
    // 迟到的压缩结果不再改写状态
    h.text.release?.();
    await tick();
    await tick();
    expect(h.orchestrator.currentPhase).toBe('idle');
    expect(h.records).toHaveLength(1);
  });

  it('强制路径：压缩已就绪时到强制阈值 → 立刻切（不等边界）；压缩及时完成则用 text', async () => {
    const h = harness({ forceWaitSec: 20 });
    h.snapshot.aiSpeaking = true;
    feed(h, 40);
    h.text.release?.();
    await waitFor(() => h.orchestrator.currentPhase === 'ready');
    feed(h, 6); // 0.92
    await waitFor(() => h.records.length === 1);
    expect(h.records[0]).toMatchObject({ trigger: 'force', strategy: 'text' });
    const early = harness({ forceWaitSec: 20 });
    early.snapshot.aiSpeaking = true;
    feed(early, 46); // 压缩中到强制
    early.text.release?.();
    await waitFor(() => early.records.length === 1);
    expect(early.records[0]).toMatchObject({ trigger: 'force', strategy: 'text' });
  });

  it('手动触发：idle 接受并进入 armed；流程中再触发被拒；记录 trigger=manual', async () => {
    const h = harness();
    expect(h.orchestrator.triggerManual()).toEqual({ accepted: true, phase: 'armed' });
    expect(h.orchestrator.triggerManual()).toMatchObject({ accepted: false, phase: 'compressing' });
    h.text.release?.();
    await waitFor(() => h.records.length === 1);
    expect(h.records[0]).toMatchObject({ trigger: 'manual', outcome: 'switched' });
    expect(h.frames[0]).toMatchObject({ phase: 'armed', trigger: 'manual' });
  });

  it('中途启用视频：triggerManual({ mediaMode }) → trigger=media、不等后台任务（委派管道开着也切）、cutover 带 mediaMode、帧全程带 mediaMode、记录 trigger=media', async () => {
    const h = harness({ waitDelegations: true, maxWaitBoundarySec: 30 });
    h.snapshot.runningDelegations = [{ taskId: 'task_1', toolCallId: 'tc1', summary: '查机票', startedAt: h.clock.now - 30_000 }];
    h.snapshot.pendingToolCall = true; // 委派管道开着（常规切换里算未闭合调用）
    h.snapshot.pendingForegroundToolCall = false; // 但没有前台直调在途
    expect(h.orchestrator.triggerManual({ mediaMode: 'video' })).toEqual({ accepted: true, phase: 'armed' });
    h.text.release?.();
    await waitFor(() => h.records.length === 1);
    expect(h.cutovers).toEqual([{ carryover: expect.stringContaining('[后台任务] 进行中：\n- #task_1 查机票'), trigger: 'media', mediaMode: 'video' }]);
    expect(h.records[0]).toMatchObject({ trigger: 'media', outcome: 'switched', strategy: 'text' });
    expect(h.frames.length).toBeGreaterThan(0);
    expect(h.frames.every((frame) => frame.trigger === 'media' && frame.mediaMode === 'video')).toBe(true);
    expect(h.frames.at(-1)).toMatchObject({ phase: 'switched', generation: 2, mediaMode: 'video' });
    // 切完目标清掉：之后的常规触发（armed → compressing，text 压缩挂起中）不再带 mediaMode
    expect(h.orchestrator.triggerManual()).toEqual({ accepted: true, phase: 'armed' });
    expect(h.frames.at(-1)).toMatchObject({ phase: 'compressing', trigger: 'manual' });
    expect(h.frames.at(-1)?.mediaMode).toBeUndefined();
    h.orchestrator.dispose();
  });

  it('不等后台任务时前台直调在途仍不是边界；recent 方案的最近原文从窗口起点读（渲染保尾），不只切点之后', async () => {
    const h = harness({ waitDelegations: false, strategy: 'recent' });
    h.snapshot.pendingToolCall = true;
    h.snapshot.pendingForegroundToolCall = true;
    expect(h.orchestrator.triggerManual({ mediaMode: 'video' }).accepted).toBe(true);
    await waitFor(() => h.orchestrator.currentPhase === 'ready');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(0);
    h.snapshot.pendingForegroundToolCall = false;
    await waitFor(() => h.records.length === 1);
    const deltaRead = h.reads.at(-1)!;
    expect(deltaRead.fromTs).toBe(h.host.startedAt);
    expect(deltaRead.afterTranscriptId).toBeUndefined();
    expect(h.cutovers[0]?.carryover).toContain('[最近对话原文]');
    expect(h.cutovers[0]?.carryover).toContain('窗口里的一句');
    expect(h.records[0]).toMatchObject({ strategy: 'recent', trigger: 'media', model: '' });
  });

  it('cutover 抛错：failed 记录（含 carryover）与 failed 帧（error 原样），回 idle 不重试、不换代，carryover 可取', async () => {
    const h = harness();
    h.failCutover.value = true;
    feed(h, 40);
    h.text.release?.();
    await waitFor(() => h.records.length === 1);
    expect(h.records[0]).toMatchObject({ outcome: 'failed', error: 'B 连不上', fromGeneration: 1, toGeneration: 2 });
    expect(h.records[0]?.carryoverText).toContain('总览');
    expect(h.frames.at(-1)).toMatchObject({ phase: 'failed', error: 'B 连不上', generation: 1, blocking: false });
    expect(h.orchestrator.currentPhase).toBe('idle');
    expect(h.orchestrator.failedCarryover).toBe(h.records[0]?.carryoverText);
    expect(h.meter.snapshot().generation).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.cutovers).toHaveLength(1);
  });

  it('idle 用量帧：首次观察即发一条；ratio 变化 ≥ 0.01 且距上次 ≥ 5s 才再发', async () => {
    const h = harness();
    feed(h, 10);
    expect(phases(h)).toEqual(['idle']);
    h.clock.now += 6_000;
    feed(h, 1);
    expect(phases(h)).toEqual(['idle', 'idle']);
    expect(h.frames[1]?.ratio).toBeCloseTo(0.22, 5);
  });

  it('dispose：压缩中卸载后不再发帧、不切换；status 仍可读', async () => {
    const h = harness();
    feed(h, 40);
    const before = h.frames.length;
    h.orchestrator.dispose();
    h.text.release?.();
    await tick();
    await tick();
    expect(h.frames).toHaveLength(before);
    expect(h.cutovers).toHaveLength(0);
    expect(h.orchestrator.triggerManual()).toMatchObject({ accepted: false, reason: '会话已结束' });
    expect(h.orchestrator.status().phase).toBe('idle');
  });

  it('init 基数本身就超过触发阈值：不按 token 触发（换代也还是超），对话增量 ≥ 上限 5% 才切', async () => {
    const h = harness(); // contextTokens 1000 / trigger 0.8
    // 1300 字 / 1.6 ≈ 813 token 的 init：ratio 0.81 ≥ 0.8，但对话增量为 0 → 不触发
    h.meter.observeOutbound({ type: 'session.init', system: { segments: [{ kind: 'text', text: '一'.repeat(1300) }], tools: [] } } as never);
    expect(h.meter.snapshot().ratio).toBeGreaterThanOrEqual(0.8);
    expect(h.orchestrator.currentPhase).toBe('idle');
    feed(h, 2); // 增量 40 token < 50（5% × 1000）→ 仍不触发
    await tick();
    expect(h.orchestrator.currentPhase).toBe('idle');
    expect(phases(h)).not.toContain('armed');
    feed(h, 1); // 增量 60 ≥ 50 → 正常进入 armed → compressing
    await waitFor(() => h.orchestrator.currentPhase === 'compressing');
    expect(h.text.inputs).toHaveLength(1);
  });
});
