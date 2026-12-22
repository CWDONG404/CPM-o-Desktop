/**
 * 前台实时声纹门（流式）：门控上移到交互桥喂 O5 的那一跳（feedCerebellum → o5.pushAudio），
 * 把上行音频按能量切成「话段」，每积累 earlyScoreSec 的有声音频就取最近一窗交调用方异步打分
 * （engine.embed + SpeakerGate.decide）。判为非主人（硬拒绝，仅 enforce 模式会出）后，本话段后续片段
 * 标记 suppress——交互桥据此把该片换成等长静音喂 O5：既挡住非主人声音进模型、又不断 unit 时钟
 * （每秒喂 unit 是架构红线）。静音超过 gapMs 视为话段结束，重置为放行并开新话段（下一个说话人重新判定）。
 *
 * 旁路纪律（硬要求）：判定未回、判定非硬拒绝、尚未积够一窗、模型未就绪 → 一律 forward；
 * 任何异常由调用方按 forward 兜底，绝不吞用户的音频时钟。
 *
 * 架构硬伤（已知情，用户已拍板「尽量压住、不追求完美」）：判定按窗异步、音频按片实时，一次真实时
 * barge-in 的头 ~earlyScoreSec 必然先漏过去；账号级声纹预注册（SpeakerGate.seed）能让门一开场就可信、
 * 省掉首句隐式注册的预热期，把漏过去的窗压到最短。
 *
 * 纯逻辑、不碰 worker（嵌入由调用方异步供给），单测见 test/speaker-lock-foreground-gate.test.ts。
 */
import { INPUT_SAMPLE_RATE, PCM16_BYTES_PER_SAMPLE } from '@cpmo/protocol';

export type ForegroundAction = 'forward' | 'suppress';

/** 一次待打分请求：最近一窗有声音频 + 其时长；gen 用于作废跨话段 / 被取代的迟到判定。 */
export interface ForegroundDecisionRequest {
  pcm: Buffer;
  durationSec: number;
  gen: number;
}

export interface ForegroundGateOptions {
  /** 积够多少字节有声音频触发一次打分（= SpeakerGate.earlyScoreBytes）。 */
  earlyScoreBytes: number;
  /** 静音多少毫秒算一个话段结束（默认 500ms）。 */
  gapMs?: number;
}

export const FOREGROUND_GATE_DEFAULT_GAP_MS = 500;
const BYTES_PER_SEC = INPUT_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE;

export class ForegroundSpeakerGate {
  private readonly earlyScoreBytes: number;
  private readonly gapMs: number;
  /** 当前话段是否判为非主人（true → 后续片段 suppress）。 */
  private suppressing = false;
  /** 有一次打分在途（没回来前不再发起新的）。 */
  private deciding = false;
  /** 话段代号：话段结束 / 发起新一窗打分时递增，迟到的旧判定按 gen 作废。 */
  private gen = 0;
  /** 本话段见过有声音频（没见过不触发话段结束，免得静音流里反复重置）。 */
  private hadVoice = false;
  private silenceMs = 0;
  /** 上次打分以来新积累的有声字节（≥ earlyScoreBytes 触发下一次打分，持续监控话段中途换人）。 */
  private voicedSinceDecision = 0;
  /** 最近一窗有声音频（滚动，约 earlyScoreBytes，反映当前说话人）。 */
  private window: Buffer[] = [];
  private windowBytes = 0;

  constructor(options: ForegroundGateOptions) {
    this.earlyScoreBytes = Math.max(1, Math.floor(options.earlyScoreBytes));
    this.gapMs = options.gapMs ?? FOREGROUND_GATE_DEFAULT_GAP_MS;
  }

  /** 当前片该怎么处理（随时可读）。 */
  get action(): ForegroundAction {
    return this.suppressing ? 'suppress' : 'forward';
  }

  /** 是否有打分在途（测试 / 诊断用）。 */
  get busy(): boolean {
    return this.deciding;
  }

  /**
   * 吞一片上行音频。
   * @param chunk 本片 PCM16（s16le 16kHz mono）。
   * @param voiced 本片是否有声（调用方按 RMS 判）。
   * @param bytes 本片字节数（= chunk.length；静音片也要传，用于累计静音时长）。
   * @returns action = 本片 forward 还是 suppress；decision = 到点时的一次待打分请求（否则缺席）。
   */
  observe(chunk: Buffer, voiced: boolean, bytes: number): { action: ForegroundAction; decision?: ForegroundDecisionRequest } {
    if (voiced) {
      this.hadVoice = true;
      this.silenceMs = 0;
      this.window.push(chunk);
      this.windowBytes += chunk.length;
      // 只留最近约 earlyScoreBytes：丢最旧的、但保证剩余仍 ≥ earlyScoreBytes（窗不塌）
      while (this.window.length > 1 && this.windowBytes - (this.window[0]?.length ?? 0) >= this.earlyScoreBytes) {
        this.windowBytes -= this.window.shift()!.length;
      }
      this.voicedSinceDecision += chunk.length;
      let decision: ForegroundDecisionRequest | undefined;
      if (!this.deciding && this.voicedSinceDecision >= this.earlyScoreBytes) {
        const pcm = Buffer.concat(this.window);
        decision = { pcm, durationSec: pcm.length / BYTES_PER_SEC, gen: this.gen };
        this.deciding = true;
        this.voicedSinceDecision = 0;
      }
      return { action: this.action, ...(decision !== undefined ? { decision } : {}) };
    }
    // 静音片
    this.silenceMs += (bytes / BYTES_PER_SEC) * 1000;
    if (this.hadVoice && this.silenceMs >= this.gapMs) this.endUtterance();
    return { action: this.action };
  }

  /**
   * 打分回来：gen 不符（已跨话段 / 被新一窗取代）作废，不改状态；相符则硬拒绝 → suppress、否则放行。
   */
  resolve(gen: number, hardReject: boolean): void {
    if (gen !== this.gen) return; // 迟到判定作废（新话段的 deciding 已由 endUtterance 清掉）
    this.deciding = false;
    this.suppressing = hardReject;
  }

  /** 话段结束：换代号、回到放行、清窗；有在途判定会因 gen 变化而作废。 */
  private endUtterance(): void {
    this.gen += 1;
    this.suppressing = false;
    this.deciding = false;
    this.hadVoice = false;
    this.silenceMs = 0;
    this.voicedSinceDecision = 0;
    this.window = [];
    this.windowBytes = 0;
  }
}
