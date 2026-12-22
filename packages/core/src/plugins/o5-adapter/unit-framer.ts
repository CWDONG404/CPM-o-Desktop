/**
 * 1 秒 unit 分帧器（照 Go 版 adapter.go 的 PrepareInput/inputEventLocked 翻译）。
 *
 * 音频时钟红线（§14.1）：任意 PCM16 片段聚合成恰好 1 秒（16000 samples）的 unit；
 * force_commit 用静音补齐最后的残段；video 模式每 unit 恰好附一帧（最后一帧，还没帧时附黑帧占位）。
 * input_id 在 input 容器内（FC runtime 只读 message.input，顶层 input_id 对它不可见）。
 *
 * force_listen 记到下一个产出的 unit 上：浏览器上行块是 2048 样本（128ms），约 8 块才凑满一个 unit，
 * 带 forceListen 的那一块多半凑不满——旧实现只给「本次 push 凑满的 unit」打标，打断后的 force_listen
 * 约 7/8 的概率被吞掉（2026-10-15 查本机台账：10 次打断 0 个 unit 带 force_listen；单测用整秒块所以没测出来）。
 */
import {
  UNIT_PCM16_BYTES,
  PCM16_BYTES_PER_SAMPLE,
  formatInputId,
  type InputAppendEvent,
} from '@cpmo/protocol';
import { pcm16ToFloat32Base64 } from './pcm';

export type MediaMode = 'audio' | 'video';

/**
 * video 模式的视频槽占位帧：1×1 纯黑 JPEG（base64，不含 data: 前缀）。
 * O5 的 user_video 是样本级的：启用即每个 unit 都带视频槽，不存在「前几个 unit 没有、后面才有」
 * （minicpm-o5-sdk guidebook ch2「Slot 是否出现」）。会话开头第一帧还没到时（浏览器 1fps 抓帧、
 * O5 连上之前的帧被丢弃），unit 就附这张，与浏览器关摄像头时发的「视频槽保持 · 黑帧」同形。
 * 生成：sharp({ create: { width: 1, height: 1, channels: 3, background: '#000' } })
 *   .jpeg({ quality: 90, chromaSubsampling: '4:4:4' })；单测校验它能解码成 1×1 纯黑。
 */
export const VIDEO_SLOT_PLACEHOLDER_JPEG =
  '/9j/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AKoH/2Q==';

export interface UnitFragment {
  /** PCM16 s16le 片段（可为空，仅 force_commit）。 */
  pcm16?: Uint8Array;
  /** 静音补齐并强制产出 unit。 */
  forceCommit?: boolean;
  /**
   * true = 下一个产出的 unit 带 force_listen:true（本片段凑不满 unit 时记着，落到之后第一个凑满的 unit 上，只落一次）；
   * 本片段凑满的 unit 照旧都带（与旧行为一致）。false 只作用于本片段凑满的 unit。
   */
  forceListen?: boolean;
  maxSliceNums?: number;
  /** video 模式帧列表（base64），只取最后一帧；没给帧时附黑帧占位。 */
  videoFrames?: string[];
}

export class UnitFramer {
  private buffer: Uint8Array = new Uint8Array(0);
  private nextSeq: number;
  private accepting = true;
  private stopped = false;
  /** 有片段要求 force_listen、但还没落到任何 unit 上（片段凑不满 1 秒）：下一个产出的 unit 带上并清掉。 */
  private forceListenPending = false;

  /**
   * @param startSeq 起始序号：下一个 unit 的编号 = startSeq + 1（缺省 0 → unit_001）。会话切换时新一代连接的分帧器
   *   从上一代最后一个 unit 号接着编，全会话 unit_index 单调（units 表 / unit.tick / 录音 unit_from 都不回跳）。
   */
  constructor(
    private readonly mediaMode: MediaMode = 'audio',
    startSeq = 0,
  ) {
    this.nextSeq = Number.isInteger(startSeq) && startSeq > 0 ? startSeq : 0;
  }

  get hasBufferedAudio(): boolean { return this.buffer.length > 0; }

  get isAccepting(): boolean {
    return this.accepting && !this.stopped;
  }

  /** 最近一次产出的 unit 序号（还没产出过 = startSeq）。 */
  get lastSeq(): number {
    return this.nextSeq;
  }

  /** 已攒下、还没凑满一个 unit 的样本数（下一个 unit 还差 UNIT_SAMPLES − bufferedSamples）。 */
  get bufferedSamples(): number {
    return this.buffer.length / PCM16_BYTES_PER_SAMPLE;
  }

  /** 收尾：不再接受新输入（残段可由最后一次 force_commit 冲刷）。 */
  beginDrain(): void {
    this.accepting = false;
  }

  stop(): void {
    this.accepting = false;
    this.stopped = true;
    this.buffer = new Uint8Array(0);
    this.forceListenPending = false;
  }

  /** 聚合片段，返回 0..n 个完整 input.append 事件。 */
  push(fragment: UnitFragment): InputAppendEvent[] {
    if (!this.isAccepting) {
      throw new Error('MiniCPM-o 5.5 input is closing');
    }
    const pcm16 = fragment.pcm16 ?? new Uint8Array(0);
    if (pcm16.length % PCM16_BYTES_PER_SAMPLE !== 0) {
      throw new Error('invalid PCM16 byte length');
    }
    // 打断后的 force_listen 不能跟着凑不满 unit 的片段一起丢：记下来，落到下一个产出的 unit 上
    if (fragment.forceListen === true) this.forceListenPending = true;
    if (pcm16.length > 0) {
      const merged = new Uint8Array(this.buffer.length + pcm16.length);
      merged.set(this.buffer, 0);
      merged.set(pcm16, this.buffer.length);
      this.buffer = merged;
    }
    const units: InputAppendEvent[] = [];
    while (this.buffer.length >= UNIT_PCM16_BYTES) {
      const unit = this.buffer.slice(0, UNIT_PCM16_BYTES);
      this.buffer = this.buffer.slice(UNIT_PCM16_BYTES);
      units.push(this.buildEvent(fragment, unit));
    }
    // force_commit：残段静音补齐；即使 buffer 为空也产出一个全静音 unit（时钟不许断）
    if (fragment.forceCommit && (this.buffer.length > 0 || units.length === 0)) {
      const unit = new Uint8Array(UNIT_PCM16_BYTES);
      unit.set(this.buffer, 0);
      this.buffer = new Uint8Array(0);
      units.push(this.buildEvent(fragment, unit));
    }
    return units;
  }

  private buildEvent(fragment: UnitFragment, unitPcm16: Uint8Array): InputAppendEvent {
    this.nextSeq += 1;
    const inputId = formatInputId(this.nextSeq);
    const event: InputAppendEvent = {
      type: 'input.append',
      input_id: inputId,
      input: {
        audio: pcm16ToFloat32Base64(unitPcm16),
        input_id: inputId,
      },
    };
    const forceListen = this.forceListenPending ? true : fragment.forceListen;
    this.forceListenPending = false;
    if (forceListen !== undefined) event.input.force_listen = forceListen;
    if (fragment.maxSliceNums !== undefined) event.input.max_slice_nums = fragment.maxSliceNums;
    if (this.mediaMode === 'video') {
      // 视频槽不许空：有帧只取最后一帧，还没帧（会话开头首帧未到）附黑帧占位
      event.input.video_frames =
        fragment.videoFrames !== undefined && fragment.videoFrames.length > 0
          ? fragment.videoFrames.slice(-1)
          : [VIDEO_SLOT_PLACEHOLDER_JPEG];
    }
    return event;
  }
}
