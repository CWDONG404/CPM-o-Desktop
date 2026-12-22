/**
 * 入站用户音频的简易能量 VAD（bridge-v1 face 用）：只回答「用户什么时候说完」，不切段体、不落盘。
 *
 * 平台 D25 口径：前台语音模型的生成等待 = 用户说完 → 该回合首个 spoken delta，由 harness 逐回合报
 * `model_call{surface:frontend, kind:first_response}`。harness 内部没有一条「用户说完」信号能及时到达 face
 * （recording 的 VAD 只喂 turn-trace、依赖 recording 插件装载与声纹门控；unit.tick 的 lane 是模型侧状态；本机 ASR 的
 * final 转写晚几百毫秒且可选），所以 face 对平台恒速下发的 audio.frame 自己判：
 * - 一帧 RMS ≥ 阈值（dBFS）即有声，段开着；
 * - 最后一个有声帧之后静音累计 ≥ 挂起时长 → 段结束。**段结束时刻记为最后一个有声帧的到达时刻**（帧恒速到达，到达≈帧尾），
 *   挂起只决定「什么时候判定结束」而不加进时刻——平台的端到端时延从它自己播完用户音频那一刻起算
 *   （平台侧指标口径：lat = first.start − u.end），把挂起加进起点会把每回合 ~500 ms 挂起算成 harness 开销；
 * - 已结束但尚未被任何助手反应（首个 spoken delta / 前台 tool_call 检出）消费的段结束时刻 = 挂起中的锚；
 *   新的一段开始 / 结束会顶替旧锚（模型只对最近一次说话负责，平台也按「本句之后首个模型回合」配对）。
 * 复用 o5-adapter/pcm.ts 的 pcm16RmsDb（已有 RMS 计算，不重写）。
 */
import { pcm16RmsDb } from '../o5-adapter/pcm';

/** 有声判定阈值（dBFS）：平台下发的是干净的合成人声，−50 dBFS 足够灵敏且不会被数字静音触发（全零帧 = −120）。 */
export const USER_VAD_THRESHOLD_DBFS = -50;
/** 挂起：最后一个有声帧之后连续静音达到此时长才算说完（句内停顿不切段）。 */
export const USER_VAD_HANGOVER_MS = 500;

export interface UserSpeechVadOptions {
  thresholdDbfs?: number;
  hangoverMs?: number;
}

export class UserSpeechVad {
  readonly thresholdDbfs: number;
  readonly hangoverMs: number;
  private open = false;
  /** 当前开着的段是否已被助手反应（tool_call 检出）认领——结束时不再成为锚。 */
  private openClaimed = false;
  private lastVoicedEndMs = -1;
  private pendingEndMs: number | undefined;
  private segmentCount = 0;

  constructor(options: UserSpeechVadOptions = {}) {
    this.thresholdDbfs = options.thresholdDbfs ?? USER_VAD_THRESHOLD_DBFS;
    this.hangoverMs = options.hangoverMs ?? USER_VAD_HANGOVER_MS;
  }

  /** 用户正在说（最后一个有声帧之后还没静音满挂起时长）。 */
  get isOpen(): boolean {
    return this.open;
  }

  /** 已结束、尚未被消费的用户语音段结束时刻（桥时钟 ms）。 */
  get pendingEnd(): number | undefined {
    return this.pendingEndMs;
  }

  /** 已判定结束的用户语音段数。 */
  get segments(): number {
    return this.segmentCount;
  }

  /** 一帧入站音频（s16le）；nowMs = 到达时刻（桥时钟）。返回本帧是否有声。 */
  push(pcm16: Uint8Array, nowMs: number): boolean {
    const voiced = pcm16.length >= 2 && pcm16RmsDb(pcm16) >= this.thresholdDbfs;
    if (voiced) {
      if (!this.open) {
        this.open = true;
        this.openClaimed = false;
      }
      this.lastVoicedEndMs = nowMs;
      return true;
    }
    this.settle(nowMs);
    return false;
  }

  /** 没有新帧也能判结束（助手开口时补判：平台停发帧 / 帧迟到）。 */
  settle(nowMs: number): void {
    if (!this.open || nowMs - this.lastVoicedEndMs < this.hangoverMs) return;
    this.open = false;
    this.segmentCount += 1;
    if (!this.openClaimed) this.pendingEndMs = this.lastVoicedEndMs;
    this.openClaimed = false;
  }

  /**
   * 助手反应到达，取走挂起的锚（之后同一段不再报）：
   * - 首个 spoken delta（claimOpen=false）：用户还在说（段开着）时返回 undefined 且不动这段——模型压着用户开口（插话 / 应和）
   *   不算对这句话的首响，这段结束后仍可成为后面真正回答的锚；
   * - 前台 tool_call 检出（claimOpen=true）：用户还在说时同样返回 undefined，但把开着的这段认领掉——它结束时不成为锚：
   *   模型已对这句话做出反应（抢先调工具），之后的口播是回填驱动的，不是对用户说完的首响。
   */
  consume(nowMs: number, claimOpen: boolean): number | undefined {
    this.settle(nowMs);
    if (this.open) {
      if (claimOpen) {
        this.openClaimed = true;
        this.pendingEndMs = undefined;
      }
      return undefined;
    }
    const end = this.pendingEndMs;
    this.pendingEndMs = undefined;
    return end;
  }
}
