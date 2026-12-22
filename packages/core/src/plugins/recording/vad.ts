/**
 * 用户侧能量 VAD 分段状态机（简易、确定性：按 chunk 逐片推进，时长由字节数推算）：
 *
 * - 连续有声（RMS ≥ 阈值）累计 ≥ openMs → 开段（起始的有声 run 全部计入段体）；
 * - 段内连续静音累计 ≥ closeMs → 收段（尾部静音 run 裁掉，不进段体）；
 * - 段内静音后又有声：静音 run 归还段体（保持段内自然停顿）；
 * - flush()：会话结束把未收的开段强制收掉。
 *
 * 复用 o5-adapter/pcm.ts 的 pcm16RmsDb（已有 RMS 计算，不重写）。
 */
import { pcm16RmsDb } from '../o5-adapter/pcm';

const BYTES_PER_SAMPLE = 2;

export interface VadOptions {
  /** 有声判定阈值（dBFS）。 */
  thresholdDb: number;
  /** 开段：连续有声 ≥ 此时长（ms）。 */
  openMs: number;
  /** 收段：连续静音 ≥ 此时长（ms）。 */
  closeMs: number;
  /** 采样率（时长推算用）。 */
  sampleRate: number;
}

export interface VadSegment {
  /** 段体 PCM16 s16le（尾部静音已裁）。 */
  pcm: Buffer;
}

export interface VadHooks {
  /** 开段瞬间（调用方在此捕获 unit_from / 起始墙钟）；opening = 开段时已经算进段体的音频（开段前那串有声块）。 */
  onOpen?: (opening: Buffer) => void;
  /** 收段（含 flush 强制收段）。 */
  onSegment: (segment: VadSegment) => void;
}

export class VadSegmenter {
  /** idle 态的连续有声 run（开段候选）。 */
  private voicedRun: Buffer[] = [];
  private voicedRunMs = 0;
  private open = false;
  /** 段体（不含当前尾部静音 run）。 */
  private body: Buffer[] = [];
  /** 段内当前静音 run（回声则归还段体，收段则丢弃）。 */
  private tail: Buffer[] = [];
  private tailMs = 0;

  constructor(private readonly options: VadOptions, private readonly hooks: VadHooks) {}

  /** 当前是否在段内（开段后、收段前）。 */
  get isOpen(): boolean {
    return this.open;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    const buf = Buffer.from(chunk);
    const ms = (buf.length / BYTES_PER_SAMPLE / this.options.sampleRate) * 1_000;
    const voiced = pcm16RmsDb(chunk) >= this.options.thresholdDb;
    if (!this.open) {
      if (!voiced) {
        this.voicedRun = [];
        this.voicedRunMs = 0;
        return;
      }
      this.voicedRun.push(buf);
      this.voicedRunMs += ms;
      if (this.voicedRunMs >= this.options.openMs) {
        this.open = true;
        this.body = this.voicedRun;
        this.voicedRun = [];
        this.voicedRunMs = 0;
        this.tail = [];
        this.tailMs = 0;
        this.hooks.onOpen?.(Buffer.concat(this.body));
      }
      return;
    }
    if (voiced) {
      if (this.tail.length > 0) {
        this.body.push(...this.tail);
        this.tail = [];
        this.tailMs = 0;
      }
      this.body.push(buf);
      return;
    }
    this.tail.push(buf);
    this.tailMs += ms;
    if (this.tailMs >= this.options.closeMs) this.closeSegment();
  }

  /** 会话结束：开段强制收掉，idle 候选丢弃。 */
  flush(): void {
    if (this.open) this.closeSegment();
    this.voicedRun = [];
    this.voicedRunMs = 0;
  }

  private closeSegment(): void {
    const pcm = Buffer.concat(this.body);
    this.open = false;
    this.body = [];
    this.tail = [];
    this.tailMs = 0;
    if (pcm.length > 0) this.hooks.onSegment({ pcm });
  }
}
