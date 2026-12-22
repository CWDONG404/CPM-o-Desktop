/**
 * UsageMeter：逐事件估算一代 O5 连接的上下文占用（运行时不回报用量，只能自己估；SDK 口径，宁可高估）。
 *
 * 上行（订 o5 adapter 的 onOutbound，或由中心转调 observeOutbound）：
 * - session.init：system 文本段 + 工具定义 JSON 按文本公式折算，作为本代基数（再次观察到 init 以最新一条为准，不累加）；
 * - input.append：UNIT_BASE_TOKENS + 有音频·(audioTokPerSec − 基数) + 视频帧数·(videoTokPerSec − audioTokPerSec)
 *   —— 默认系数下即 8 + 12 + 68·帧数；
 * - input.tool_result(.delta) / input.standalone / input.tool_definition：文本折算。
 * 下行（订 onServerEvent）：口播 delta、think delta、tool_call 参数文本折算；口播收束的拍补一个标记 token，
 * 且每拍口播不低于 speakTokPerSec（口播极短也占位）。
 * ratio = max(tokens / contextTokens, 本代时长 / 看门狗(mediaMode))。
 */
import type { O5ClientEvent, O5ServerEvent, SessionInitEvent } from '@cpmo/protocol';
import { SPOKEN_UNIT_MARK_TOKENS, UNIT_BASE_TOKENS } from './constants';
import type { RotationConfig } from './spec';
import { estimateTextTokens } from './text-estimate';
import { adaptiveRotationPlan, UNREPORTED_UNIT_RESERVE, type AdaptiveRotationPlan } from './adaptive-policy';

export interface RotationExternalUsage {
  tokens: number;
  initialTokens: number;
  source: 'server' | 'local-estimate';
  reportedTokens?: number;
  contextTokens?: number;
  tokensPerSecond?: number;
}

export interface RotationContextLimits {
  contextTokens?: number;
  maxSessionSec?: number;
}

export interface UsageSnapshot {
  generation: number;
  /** 本代估算总量 = init 基数 + 对话增量。 */
  tokens: number;
  /** 本代对话增量（不含 init 基数）：触发必须看它——init 本身就超阈值时不能靠换代解决（换了还是超）。 */
  bodyTokens: number;
  /** max(tokenRatio, timeRatio)。 */
  ratio: number;
  tokenRatio: number;
  timeRatio: number;
  elapsedSec: number;
  contextTokens: number;
  usageSource?: 'server' | 'local-estimate' | 'legacy-estimate';
  reportedTokens?: number;
  adaptive?: AdaptiveRotationPlan;
}

export interface UsageMeterDeps {
  config: () => RotationConfig;
  mediaMode: () => 'audio' | 'video';
  now?: () => number;
  externalUsage?: () => RotationExternalUsage | undefined;
  contextLimits?: () => RotationContextLimits | undefined;
  initialEvent?: () => SessionInitEvent | undefined;
}

export class UsageMeter {
  private generation = 1;
  private generationStartedAt: number;
  /** 本代 init 基数（system 段 + 工具定义）。 */
  private baseTokens = 0;
  /** 本代除基数外的累计。 */
  private bodyTokens = 0;
  private unitsObserved = 0;
  private compressionSec = 0;
  private cutoverSec = 0;
  /** 当前拍已折算的口播 token（spoken.end 时与 speakTokPerSec 比较补差）。 */
  private spokenTokensThisUnit = 0;
  /** 已收到参数增量的 tool_call（done 时不再按 args_raw 重复折算）。 */
  private readonly toolCallsWithDelta = new Set<string>();
  private readonly listeners = new Set<(snapshot: UsageSnapshot) => void>();
  private readonly now: () => number;

  constructor(private readonly deps: UsageMeterDeps) {
    this.now = deps.now ?? Date.now;
    this.generationStartedAt = this.now();
  }

  get currentGeneration(): number {
    return this.generation;
  }

  /** 新一代开始：清零并换代。baseChars 给出新 init 任务段字数时先按字数估个基数（之后观察到真 init 以其为准）。 */
  reset(generation: number, options: { baseChars?: number } = {}): void {
    this.generation = generation;
    this.generationStartedAt = this.now();
    this.bodyTokens = 0;
    this.unitsObserved = 0;
    this.spokenTokensThisUnit = 0;
    this.toolCallsWithDelta.clear();
    this.baseTokens =
      options.baseChars !== undefined && options.baseChars > 0
        ? estimateTextTokens('一'.repeat(options.baseChars), this.deps.config().estimatorZhCharsPerToken)
        : 0;
    const initialEvent = this.deps.initialEvent?.();
    if (initialEvent !== undefined) this.baseTokens = this.estimateInitial(initialEvent);
    this.notify();
  }

  onChange(listener: (snapshot: UsageSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(): UsageSnapshot {
    const config = this.deps.config();
    const external = this.deps.externalUsage?.();
    const limits = this.deps.contextLimits?.();
    const validExternal = external !== undefined && Number.isFinite(external.tokens) && external.tokens >= 0
      && Number.isFinite(external.initialTokens) && external.initialTokens >= 0 ? external : undefined;
    const capacities = [limits?.contextTokens, validExternal?.contextTokens]
      .filter((value): value is number => Number.isSafeInteger(value) && value! > 0);
    const declaredCapacity = capacities.length > 0 ? Math.min(...capacities) : undefined;
    const contextTokens = declaredCapacity !== undefined ? Math.min(config.contextTokens, declaredCapacity) : config.contextTokens;
    const hasReported = Number.isSafeInteger(validExternal?.reportedTokens) && validExternal!.reportedTokens! >= 0;
    // 每拍隐藏增量预留只护「端点声明了硬上限、却不回报真实位置」的情况；两样都不报的旧端点沿用原估算，
    // 否则开了切换的会话在旧 v4 池上约 2 分钟就切一次（148 tok/拍 vs 原 20）。
    const unitReserve = declaredCapacity !== undefined ? UNREPORTED_UNIT_RESERVE : 0;
    const fallbackBody = this.bodyTokens + this.unitsObserved * unitReserve;
    const tokens = validExternal === undefined ? this.baseTokens + fallbackBody
      : hasReported ? validExternal.tokens
        : Math.max(validExternal.tokens, validExternal.initialTokens + fallbackBody);
    const bodyTokens = validExternal === undefined ? tokens - this.baseTokens : Math.max(0, tokens - validExternal.initialTokens);
    const elapsedSec = Math.max(0, (this.now() - this.generationStartedAt) / 1_000);
    const configuredWatchdog = this.deps.mediaMode() === 'video' ? config.watchdogVideoSec : config.watchdogAudioSec;
    const watchdogSec = Number.isFinite(limits?.maxSessionSec) && limits!.maxSessionSec! > 0
      ? Math.min(configuredWatchdog, limits!.maxSessionSec!) : configuredWatchdog;
    const tokenRatio = tokens / Math.max(1, contextTokens);
    const timeRatio = elapsedSec / Math.max(1, watchdogSec);
    const ratio = Math.max(tokenRatio, timeRatio);
    return {
      generation: this.generation,
      tokens,
      bodyTokens,
      ratio,
      tokenRatio,
      timeRatio,
      elapsedSec,
      contextTokens,
      usageSource: validExternal?.source ?? 'legacy-estimate',
      ...(hasReported ? { reportedTokens: validExternal!.reportedTokens } : {}),
      ...(validExternal !== undefined || declaredCapacity !== undefined ? { adaptive: adaptiveRotationPlan({
        config, capacity: contextTokens, tokens,
        tokensPerSecond: hasReported ? validExternal!.tokensPerSecond ?? 0
          : (this.deps.mediaMode() === 'video' ? config.estimatorVideoTokPerSec : config.estimatorAudioTokPerSec)
            + unitReserve + Math.ceil(config.estimatorSpeakTokPerSec),
        compressionSec: this.compressionSec, cutoverSec: this.cutoverSec,
      }) } : {}),
    };
  }

  refresh(): void { this.notify(); }

  recordCompression(milliseconds: number): void {
    if (Number.isFinite(milliseconds) && milliseconds >= 0) {
      this.compressionSec = Math.max(milliseconds / 1000, this.compressionSec * .8);
    }
  }

  recordCutover(milliseconds: number): void {
    if (Number.isFinite(milliseconds) && milliseconds >= 0) {
      this.cutoverSec = Math.max(milliseconds / 1000, this.cutoverSec * .8);
    }
  }

  observeOutbound(event: O5ClientEvent): void {
    const zh = this.deps.config().estimatorZhCharsPerToken;
    switch (event.type) {
      case 'session.init': {
        this.baseTokens = this.estimateInitial(event);
        break;
      }
      case 'input.append': {
        const config = this.deps.config();
        const hasAudio = event.input.audio !== '';
        const frames = event.input.video_frames?.length ?? 0;
        const audioPart = hasAudio ? Math.max(0, config.estimatorAudioTokPerSec - UNIT_BASE_TOKENS) : 0;
        const videoPart = frames * Math.max(0, config.estimatorVideoTokPerSec - config.estimatorAudioTokPerSec);
        this.bodyTokens += UNIT_BASE_TOKENS + audioPart + videoPart;
        this.unitsObserved += 1;
        break;
      }
      case 'input.tool_result':
        this.bodyTokens += estimateTextTokens(event.result, zh);
        break;
      case 'input.tool_result.delta':
        this.bodyTokens += estimateTextTokens(event.delta, zh);
        break;
      case 'input.standalone':
        this.bodyTokens += estimateTextTokens(event.text, zh);
        break;
      case 'input.tool_definition':
        this.bodyTokens += estimateTextTokens(JSON.stringify(event.tool), zh);
        break;
      default:
        return;
    }
    this.notify();
  }

  observeServerEvent(event: O5ServerEvent): void {
    const config = this.deps.config();
    const zh = config.estimatorZhCharsPerToken;
    switch (event.type) {
      case 'response.spoken.delta': {
        const tokens = estimateTextTokens(event.text, zh);
        this.bodyTokens += tokens;
        this.spokenTokensThisUnit += tokens;
        break;
      }
      case 'response.spoken.end': {
        if (event.reason !== 'listen') {
          // 这一拍在说话：补标记 token，且不低于每秒口播系数（文字极短的拍也占位）
          this.bodyTokens += SPOKEN_UNIT_MARK_TOKENS + Math.max(0, Math.ceil(config.estimatorSpeakTokPerSec - this.spokenTokensThisUnit));
        }
        this.spokenTokensThisUnit = 0;
        break;
      }
      case 'response.think.delta':
        this.bodyTokens += estimateTextTokens(event.delta, zh);
        break;
      case 'response.tool_call.begin':
        this.bodyTokens += estimateTextTokens(event.name, zh);
        break;
      case 'response.tool_call.delta':
        this.toolCallsWithDelta.add(event.tool_call_id);
        this.bodyTokens += estimateTextTokens(event.args_delta, zh);
        break;
      case 'response.tool_call.done':
        if (!this.toolCallsWithDelta.delete(event.tool_call_id)) this.bodyTokens += estimateTextTokens(event.args_raw, zh);
        break;
      default:
        return;
    }
    this.notify();
  }

  private notify(): void {
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  private estimateInitial(event: SessionInitEvent): number {
    const text = event.system.segments.map(segment => segment.kind === 'text' ? segment.text : '').join('\n');
    const zh = this.deps.config().estimatorZhCharsPerToken;
    return estimateTextTokens(text, zh) + estimateTextTokens(JSON.stringify(event.system.tools), zh);
  }
}
