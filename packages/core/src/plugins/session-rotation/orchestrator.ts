/**
 * RotationOrchestrator：每个会话一个，状态机 idle → armed → compressing → ready → cutting → switched（回 idle）；
 * 失败 failed（如实报错、回 idle、不重试）。只经 RotationHost 动连接（bridge 实现），自己只管计量阈值、
 * 压缩、稳定边界与落库（IMPL-SPEC §2）。
 *
 * - idle：计量；ratio ≥ triggerRatio → armed（记切点 K、冻结窗口 [lastCut, K]）；
 * - compressing：策略 compress()（text 失败重试在策略内；再失败降级 recent）；
 * - ready：等稳定边界 = 用户静默 ≥ idleMs 且 AI 不在说话 且 无未闭合 tool_call 且 后端就绪 且（waitDelegations 时）
 *   无运行中委派；等待超过 maxWaitBoundarySec 后放宽委派条件；
 * - 强制：ratio ≥ forceRatio 且未 ready → 阻塞帧，最多等 forceWaitSec，超时中止压缩、用 recent 立刻切（忽略边界）；
 * - cutting：先把待定稿的识别段 / 未收束转写段收齐（drain），读切点之后的 delta，渲染 carryover，host.cutover()。
 * - 中途启用视频（triggerManual({ mediaMode:'video' })，trigger=media）：同一条流程，只是 cutover 带目标媒体模式、
 *   不等后台任务（委派调用在切换时进 keptToolCalls、任务照跑），全程帧带 mediaMode 供前端说「切换到视频会话」。
 * 帧：阶段变化必发；idle 中 ratio 变化 ≥ 0.01 且距上次 ≥ 5s 发一条（供用量环）。
 */
import type {
  RotationPhase,
  RotationHost,
  RotationStatusView,
  RotationTrigger,
  RotationTriggerResult,
  RotationStrategy,
  SessionRotationRecord,
} from '@cpmo/protocol';
import { isStableBoundary } from './boundary';
import { maxEventsForBudget } from './carryover';
import { compressWindow } from './compress-step';
import { BOUNDARY_POLL_MS, FRAME_MIN_INTERVAL_MS, FRAME_RATIO_STEP, MIN_GROWTH_RATIO } from './constants';
import { planCutover, type CutPoint, type PendingMemory, type PreviousMemory } from './cutover';
import { buildRotationFrame, type RotationFrameExtra } from './frames';
import type { RotationConfig } from './spec';
import type { NewRotationRecord } from './store';
import type { MemoryStrategy, Timeline } from './strategies/types';
import type { TimelineRange } from './timeline';
import type { UsageMeter, UsageSnapshot } from './usage-meter';

export interface OrchestratorDeps {
  host: RotationHost;
  config: () => RotationConfig;
  meter: UsageMeter;
  strategies: Record<RotationStrategy, MemoryStrategy>;
  readTimeline: (range: TimelineRange) => Timeline;
  /** 切换前收齐：等待待定稿的语音识别段 + 落库未收束的转写段。永不抛错由实现保证；这里也兜一层。 */
  drain: (sessionId: string) => Promise<void>;
  store: { insert(record: NewRotationRecord): SessionRotationRecord };
  trace: (summary: string, data?: unknown) => void;
  now?: () => number;
  /** 稳定边界轮询间隔（测试注入；缺省 BOUNDARY_POLL_MS）。 */
  pollMs?: number;
}

const EMPTY_TIMELINE: Timeline = { lines: [], userLines: 0, lastTranscriptId: 0 };
const MS_PER_SEC = 1_000;

export class RotationOrchestrator {
  private phase: RotationPhase = 'idle';
  private trigger: RotationTrigger | undefined;
  private forcing = false;
  private cut: CutPoint | undefined;
  private pending: PendingMemory | undefined;
  private compressAbort: AbortController | undefined;
  private compressSeq = 0;
  private compressStartedAt = 0;
  private readyAt = 0;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private forceTimer: ReturnType<typeof setTimeout> | undefined;
  private forceDeadline = Infinity;
  private lastFrame = { ratio: -1, at: 0 };
  /** 上一代落定的记忆（结构化 + 渲染块原样）。 */
  private previous: PreviousMemory = { memoryText: '' };
  /** 压缩窗口起点（上一次切点 K；首代 = 会话开始）与转写行游标（上次压缩读到的最大行 id）。 */
  private windowFromTs: number;
  private transcriptCursor: number | undefined;
  private lastSwitchAt: number | undefined;
  private lastFailedCarryover: string | undefined;
  /** 本次切换的目标媒体模式（中途启用视频；缺省沿用本会话的）。 */
  private targetMediaMode: 'audio' | 'video' | undefined;
  private disposed = false;
  /** 「init 基数已超阈值」只告警一次（每代复位）。 */
  private initOverThresholdWarned = false;
  private readonly now: () => number;
  private readonly unsubscribeMeter: () => void;

  constructor(private readonly deps: OrchestratorDeps) {
    this.now = deps.now ?? Date.now;
    this.windowFromTs = deps.host.startedAt;
    this.unsubscribeMeter = deps.meter.onChange((snapshot) => this.onUsage(snapshot));
  }

  get currentPhase(): RotationPhase {
    return this.phase;
  }

  /** 最近一次切换失败时未能带过去的 carryover（用户重连时 bridge 可取用）。 */
  get failedCarryover(): string | undefined {
    return this.lastFailedCarryover;
  }

  status(): RotationStatusView {
    const usage = this.deps.meter.snapshot();
    return {
      enabled: true,
      sessionId: this.deps.host.sessionId,
      generation: this.deps.host.generation(),
      phase: this.phase,
      ratio: usage.ratio,
      tokensEst: usage.tokens,
      contextTokens: usage.contextTokens,
      elapsedSec: usage.elapsedSec,
      strategy: this.deps.config().strategy,
      ...(usage.usageSource !== undefined ? { usageSource: usage.usageSource } : {}),
      ...(usage.reportedTokens !== undefined ? { reportedTokens: usage.reportedTokens } : {}),
      ...(usage.adaptive !== undefined ? { adaptive: usage.adaptive } : {}),
      ...(this.lastSwitchAt !== undefined ? { lastSwitchAt: this.lastSwitchAt } : {}),
    };
  }

  /**
   * 手动触发：idle 才接受，直接 armed → …。不带 mediaMode = 诊断页的「立即压缩并切换」（trigger=manual）；
   * 带 mediaMode = 用户中途改媒体模式（trigger=media：新一代连接按该模式建立，不等后台任务）。
   */
  triggerManual(options: { mediaMode?: 'audio' | 'video' } = {}): RotationTriggerResult {
    if (this.disposed) return { accepted: false, phase: this.phase, reason: '会话已结束' };
    if (this.phase !== 'idle') return { accepted: false, phase: this.phase, reason: '本会话已在切换流程中' };
    this.targetMediaMode = options.mediaMode;
    void this.arm(options.mediaMode !== undefined ? 'media' : 'manual');
    return { accepted: true, phase: 'armed' };
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeMeter();
    this.stopTimers();
    this.compressAbort?.abort();
    this.phase = 'idle';
  }

  // ─── 计量 → 阈值 ────────────────────────────────────────

  private onUsage(snapshot: UsageSnapshot): void {
    if (this.disposed) return;
    const config = this.deps.config();
    if (this.phase === 'idle') {
      const now = this.now();
      if (Math.abs(snapshot.ratio - this.lastFrame.ratio) >= FRAME_RATIO_STEP && now - this.lastFrame.at >= FRAME_MIN_INTERVAL_MS) {
        this.emit('idle');
      }
      const triggerRatio = snapshot.adaptive !== undefined
        ? snapshot.adaptive.triggerTokens / snapshot.contextTokens : config.triggerRatio;
      if (this.thresholdReached(snapshot, triggerRatio, config.triggerRatio)) void this.arm('ratio');
    }
    const forceRatio = snapshot.adaptive !== undefined
      ? snapshot.adaptive.forceTokens / snapshot.contextTokens : config.forceRatio;
    if (this.thresholdReached(snapshot, forceRatio, config.forceRatio)) this.engageForce();
    if (this.forcing && snapshot.adaptive !== undefined) this.scheduleForceWait(snapshot.adaptive.forceWaitSec);
  }

  /**
   * 阈值判定：时长兜底直接算；按 token 算时还要求本代对话增量 ≥ MIN_GROWTH_RATIO × 上限——
   * init 基数本身就超阈值（上限配得太小 / 工具面太大）时换代无济于事，只告警一次、不切。
   */
  private thresholdReached(snapshot: UsageSnapshot, threshold: number, timeThreshold = threshold): boolean {
    if (snapshot.timeRatio >= timeThreshold) return true;
    if (snapshot.tokenRatio < threshold) return false;
    if (snapshot.bodyTokens >= MIN_GROWTH_RATIO * snapshot.contextTokens) return true;
    if (snapshot.adaptive !== undefined && snapshot.tokens >= snapshot.adaptive.forceTokens
      && snapshot.bodyTokens > 0 && snapshot.tokens - snapshot.bodyTokens < snapshot.adaptive.forceTokens) return true;
    if (!this.initOverThresholdWarned) {
      this.initOverThresholdWarned = true;
      this.deps.trace('init-over-threshold', {
        sessionId: this.deps.host.sessionId,
        generation: snapshot.generation,
        tokens: snapshot.tokens,
        bodyTokens: snapshot.bodyTokens,
        contextTokens: snapshot.contextTokens,
        threshold,
      });
    }
    return false;
  }

  private async arm(trigger: RotationTrigger): Promise<void> {
    if (this.phase !== 'idle') return;
    const usage = this.deps.meter.snapshot();
    const snapshot = this.deps.host.snapshot();
    this.phase = 'armed';
    this.trigger = trigger;
    this.cut = { ts: this.now(), unitIndex: snapshot.lastUnitIndex, ratio: usage.ratio, tokens: usage.tokens };
    this.deps.trace('armed', { sessionId: this.deps.host.sessionId, trigger, cut: this.cut });
    this.emit('armed');
    await this.compress();
  }

  // ─── 压缩 ────────────────────────────────────────────────

  private async compress(): Promise<void> {
    const cut = this.cut;
    if (cut === undefined) return;
    const seq = (this.compressSeq += 1);
    this.phase = 'compressing';
    this.compressStartedAt = this.now();
    this.emit('compressing');
    const config = this.deps.config();
    const timeline = this.safeRead({
      sessionId: this.deps.host.sessionId,
      fromTs: this.windowFromTs,
      toTs: cut.ts,
      ...(this.transcriptCursor !== undefined ? { afterTranscriptId: this.transcriptCursor } : {}),
    });
    const abort = new AbortController();
    this.compressAbort = abort;
    let pending: PendingMemory;
    try {
      pending = await compressWindow({ strategies: this.deps.strategies, trace: this.deps.trace, now: this.now }, config.strategy, {
        sessionId: this.deps.host.sessionId,
        generation: this.deps.host.generation(),
        startedAt: this.deps.host.startedAt,
        windowFromTs: this.windowFromTs,
        windowToTs: cut.ts,
        timeline,
        ...(this.previous.memory !== undefined ? { previous: this.previous.memory } : {}),
        trigger: this.trigger ?? 'ratio',
        maxEvents: maxEventsForBudget(config.memoryMaxChars),
        signal: abort.signal,
      });
    } catch (error) {
      // 只有被强制路径 / 卸载中止才会到这里（recent 不会失败；text 失败已在步内降级）
      this.deps.trace('compress-aborted', { sessionId: this.deps.host.sessionId, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (abort.signal.aborted || seq !== this.compressSeq || this.disposed || this.phase !== 'compressing') return;
    this.compressAbort = undefined;
    this.pending = pending;
    this.deps.meter.recordCompression(pending.compressMs);
    this.phase = 'ready';
    this.readyAt = this.now();
    this.emit('ready');
    if (this.forcing) {
      void this.cutover('force');
      return;
    }
    this.startPoll();
  }

  private safeRead(range: TimelineRange): Timeline {
    try {
      return this.deps.readTimeline(range);
    } catch (error) {
      this.deps.trace('timeline-read-failed', { sessionId: range.sessionId, error: error instanceof Error ? error.message : String(error) });
      return { ...EMPTY_TIMELINE, lastTranscriptId: range.afterTranscriptId ?? 0 };
    }
  }

  // ─── 稳定边界 ──────────────────────────────────────────

  private startPoll(): void {
    this.stopPoll();
    this.pollTimer = setInterval(() => this.checkBoundary(), this.deps.pollMs ?? BOUNDARY_POLL_MS);
  }

  private checkBoundary(): void {
    if (this.phase !== 'ready') return this.stopPoll();
    const config = this.deps.config();
    // 用户中途启用视频：是用户点的，不让他等后台任务做完（任务照跑、结论进任务页 + 新连接 init 的「后台任务」段）
    const effective = this.trigger === 'media' ? { ...config, waitDelegations: false } : config;
    const stable = isStableBoundary({ snapshot: this.deps.host.snapshot(), config: effective, now: this.now(), readyAt: this.readyAt });
    if (stable) void this.cutover(this.trigger ?? 'ratio');
  }

  // ─── 强制路径 ──────────────────────────────────────────

  private engageForce(): void {
    if (this.forcing || this.disposed) return;
    this.forcing = true;
    this.trigger = 'force';
    const waitSec = this.deps.meter.snapshot().adaptive?.forceWaitSec ?? this.deps.config().forceWaitSec;
    const waitMs = waitSec * MS_PER_SEC;
    this.deps.trace('force-engaged', { sessionId: this.deps.host.sessionId, phase: this.phase, waitMs });
    switch (this.phase) {
      case 'idle':
        this.scheduleForceWait(waitSec);
        void this.arm('force');
        return;
      case 'armed':
      case 'compressing':
        this.emit(this.phase);
        this.scheduleForceWait(waitSec);
        return;
      case 'ready':
        void this.cutover('force');
        return;
      default:
        return;
    }
  }

  private scheduleForceWait(seconds: number): void {
    if (this.phase === 'ready' || this.phase === 'cutting') return;
    const deadline = this.now() + Math.max(0, seconds) * MS_PER_SEC;
    if (deadline >= this.forceDeadline) return;
    if (this.forceTimer !== undefined) clearTimeout(this.forceTimer);
    this.forceDeadline = deadline;
    this.forceTimer = setTimeout(() => this.forceCut(), Math.max(0, deadline - this.now()));
  }

  /** 强制等待到点：压缩还没完 → 中止它，用 recent（上一代记忆块原样 + 最近原文）立刻切。 */
  private forceCut(): void {
    this.forceTimer = undefined;
    if (this.disposed || this.phase === 'ready' || this.phase === 'cutting' || this.phase === 'idle') return;
    this.compressAbort?.abort();
    this.compressAbort = undefined;
    this.compressSeq += 1;
    this.deps.meter.recordCompression(Math.max(0, this.now() - this.compressStartedAt));
    this.pending = { strategy: 'recent', model: '', compressMs: 0, transcriptMissing: true, timeline: { ...EMPTY_TIMELINE, lastTranscriptId: this.transcriptCursor ?? 0 }, fallbackError: '强制切换：压缩未在时限内完成' };
    this.deps.trace('force-cut', { sessionId: this.deps.host.sessionId, phase: this.phase });
    void this.cutover('force');
  }

  // ─── 切换 ────────────────────────────────────────────────

  private async cutover(trigger: RotationTrigger): Promise<void> {
    const cut = this.cut;
    const pending = this.pending;
    if (this.phase === 'cutting' || this.disposed || cut === undefined || pending === undefined) return;
    this.stopTimers();
    this.phase = 'cutting';
    this.trigger = trigger;
    this.emit('cutting', { blocking: true, strategy: pending.strategy });
    const host = this.deps.host;
    const config = this.deps.config();
    const cutStarted = this.now();
    try {
      await this.deps.drain(host.sessionId);
    } catch {
      // 收齐失败只影响 delta 完整度，不阻塞切换
    }
    const nowTs = this.now();
    // text：切点之前的窗口已整理成记忆，最近原文只取切点之后；recent（配置 / 降级 / 强制 / 插件关着时的中途启用视频）：
    // 窗口没有被整理，最近原文从窗口起点读起（渲染时按预算保尾），否则只剩切点之后的一两秒、「带最近原文」就落空了
    const delta =
      pending.strategy === 'recent' && pending.memory === undefined
        ? this.safeRead({
            sessionId: host.sessionId,
            fromTs: this.windowFromTs,
            toTs: nowTs,
            ...(this.transcriptCursor !== undefined ? { afterTranscriptId: this.transcriptCursor } : {}),
          })
        : this.safeRead({ sessionId: host.sessionId, fromTs: cut.ts + 1, toTs: nowTs, afterTranscriptId: pending.timeline.lastTranscriptId });
    const fromGeneration = host.generation();
    const mediaMode = this.targetMediaMode;
    const { carry, memory, base } = planCutover({
      host: { sessionId: host.sessionId, startedAt: host.startedAt, generation: fromGeneration },
      snapshot: host.snapshot(),
      cut,
      pending,
      previous: this.previous,
      deltaLines: delta.lines,
      trigger,
      nowTs,
      config,
    });
    try {
      const result = await host.cutover(carry.text, { trigger, ...(mediaMode !== undefined ? { mediaMode } : {}) });
      this.deps.meter.recordCutover(result.latencyMs);
      this.safeInsert({ ...base, outcome: 'switched', toGeneration: result.generation, cutoverMs: result.latencyMs });
      this.previous = { memoryText: carry.memoryText, ...(memory !== undefined ? { memory } : {}) };
      this.windowFromTs = cut.ts;
      this.transcriptCursor = pending.timeline.lastTranscriptId;
      this.lastSwitchAt = this.now();
      this.lastFailedCarryover = undefined;
      this.deps.meter.reset(result.generation, { baseChars: result.initChars });
      this.initOverThresholdWarned = false;
      this.deps.trace('switched', {
        sessionId: host.sessionId,
        from: fromGeneration,
        to: result.generation,
        latencyMs: result.latencyMs,
        memoryChars: carry.memoryChars,
        deltaChars: carry.deltaChars,
        ...(mediaMode !== undefined ? { mediaMode } : {}),
      });
      this.resetToIdle();
      this.emit('switched', {
        generation: result.generation,
        strategy: pending.strategy,
        trigger,
        memoryChars: carry.memoryChars,
        deltaChars: carry.deltaChars,
        latencyMs: result.latencyMs,
        ...(mediaMode !== undefined ? { mediaMode } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const latencyMs = Math.max(0, Math.round(this.now() - cutStarted));
      this.safeInsert({ ...base, outcome: 'failed', toGeneration: fromGeneration + 1, cutoverMs: latencyMs, error: message });
      this.lastFailedCarryover = carry.text;
      this.deps.trace('cutover-failed', { sessionId: host.sessionId, error: message });
      this.resetToIdle();
      this.emit('failed', { strategy: pending.strategy, trigger, error: message, latencyMs, ...(mediaMode !== undefined ? { mediaMode } : {}) });
    }
  }

  private safeInsert(record: NewRotationRecord): void {
    try {
      this.deps.store.insert(record);
    } catch (error) {
      this.deps.trace('record-insert-failed', { sessionId: record.sessionId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private resetToIdle(): void {
    this.stopTimers();
    this.phase = 'idle';
    this.trigger = undefined;
    this.forcing = false;
    this.cut = undefined;
    this.pending = undefined;
    this.compressAbort = undefined;
    this.targetMediaMode = undefined;
    this.lastFrame = { ratio: -1, at: 0 };
  }

  private stopPoll(): void {
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private stopTimers(): void {
    this.stopPoll();
    if (this.forceTimer !== undefined) clearTimeout(this.forceTimer);
    this.forceTimer = undefined;
    this.forceDeadline = Infinity;
  }

  // ─── 下行帧 ────────────────────────────────────────────

  private emit(phase: RotationPhase, extra: RotationFrameExtra = {}): void {
    const frame = buildRotationFrame(
      {
        phase,
        generation: this.deps.host.generation(),
        ratio: this.deps.meter.snapshot().ratio,
        blocking: this.forcing && phase !== 'idle',
        ...(this.trigger !== undefined ? { trigger: this.trigger } : {}),
        ...(this.pending?.strategy !== undefined ? { strategy: this.pending.strategy } : {}),
        ...(this.targetMediaMode !== undefined ? { mediaMode: this.targetMediaMode } : {}),
        ts: this.now(),
      },
      extra,
    );
    this.lastFrame = { ratio: frame.ratio, at: frame.ts };
    try {
      this.deps.host.emit(frame);
    } catch {
      // 下行是旁路：帧发不出去不影响状态机
    }
  }
}
