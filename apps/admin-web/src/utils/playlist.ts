/**
 * 连播的纯函数：显示时合并出的气泡由多段 WAV 组成（store/utteranceMerge.ts），回放时一段放完接下一段，
 * 进度条按总时长走、点进度条跳到对应那一段的对应位置。时长取录音段元数据（ms，按 PCM 字节数推算，与 WAV 一致）；
 * 缺失 / 为 0 的段按 0 计，总时长为 0 时按段数均分（不至于除零、进度条也还能动）。
 *
 * 单测：apps/admin-web/test/playlist.test.ts
 */

export interface PlaylistItem {
  durationMs: number;
}

const ms = (item: PlaylistItem): number => (Number.isFinite(item.durationMs) && item.durationMs > 0 ? item.durationMs : 0);

/** 总时长（ms）。 */
export function playlistTotalMs(items: readonly PlaylistItem[]): number {
  return items.reduce((sum, item) => sum + ms(item), 0);
}

/** 第 index 段之前各段的时长和（ms）。 */
export function playlistOffsetMs(items: readonly PlaylistItem[], index: number): number {
  let offset = 0;
  for (let i = 0; i < Math.min(index, items.length); i++) offset += ms(items[i]!);
  return offset;
}

/** 第 index 段播到 currentSec 秒时的整体进度 0..1。 */
export function playlistProgress(items: readonly PlaylistItem[], index: number, currentSec: number): number {
  if (items.length === 0) return 0;
  const safeIndex = Math.min(Math.max(index, 0), items.length - 1);
  const total = playlistTotalMs(items);
  if (total <= 0) return Math.min((safeIndex + 1) / items.length, 1);
  const within = Math.min(Math.max(currentSec, 0) * 1_000, ms(items[safeIndex]!));
  return Math.min((playlistOffsetMs(items, safeIndex) + within) / total, 1);
}

/** 整体进度 fraction（0..1）→ 落在第几段、段内第几秒。 */
export function playlistSeek(items: readonly PlaylistItem[], fraction: number): { index: number; offsetSec: number } {
  if (items.length === 0) return { index: 0, offsetSec: 0 };
  const clamped = Math.min(Math.max(Number.isFinite(fraction) ? fraction : 0, 0), 1);
  const total = playlistTotalMs(items);
  if (total <= 0) return { index: Math.min(Math.floor(clamped * items.length), items.length - 1), offsetSec: 0 };
  let target = clamped * total;
  for (let i = 0; i < items.length; i++) {
    const length = ms(items[i]!);
    // 落在本段内（最后一段吃掉末尾，含 fraction=1）
    if (target < length || i === items.length - 1) return { index: i, offsetSec: Math.min(target, length) / 1_000 };
    target -= length;
  }
  return { index: items.length - 1, offsetSec: 0 };
}

// ─── 连播控制器（框架无关；hooks/useUtterancePlayback 包一层 React 状态，测试直接喂音频替身） ───

/** 连播的一段（录音段 id + 元数据时长）。 */
export interface PlaybackPart extends PlaylistItem {
  id: string;
}

/** 用到的 HTMLAudioElement 子集。 */
export interface AudioLike {
  src: string;
  preload: string;
  currentTime: number;
  readonly duration: number;
  onended: ((event: Event) => unknown) | null;
  onerror: ((event: Event | string) => unknown) | null;
  ontimeupdate: ((event: Event) => unknown) | null;
  play(): Promise<void>;
  pause(): void;
}

export interface PlaybackState {
  /** 正在放的条目 id（toggle 传的那个；null = 没在放）。 */
  playingId: string | null;
  /** 0..1（连播按总时长）。 */
  progress: number;
}

export interface SequentialPlayerDeps {
  createAudio(): AudioLike;
  urlOf(partId: string): string;
  onChange(state: PlaybackState): void;
}

/**
 * 一个音频元素按顺序放完一组段：一段放完（ended）接下一段；某一段加载失败（error）跳过接着放；
 * 播放被拒（不是被新的加载打断，例如浏览器不让自动播放）就停。再点同一条 = 停；点别的条目 = 换成它从头放。
 */
export class SequentialPlayer {
  private audio: AudioLike | null = null;
  private queue: { id: string; parts: readonly PlaybackPart[]; index: number } | null = null;
  /** 每次开播一段 +1：过期的 play() 失败回调（已换段 / 已停）不动状态。 */
  private attempt = 0;

  constructor(private readonly deps: SequentialPlayerDeps) {}

  get playingId(): string | null {
    return this.queue?.id ?? null;
  }

  /** 开播 / 再点暂停。parts 缺省或为空 = 只放 id 这一段。 */
  toggle(id: string, parts?: readonly PlaybackPart[]): void {
    if (this.queue?.id === id) {
      this.stop();
      return;
    }
    const audio = this.ensureAudio();
    audio.pause();
    this.queue = { id, parts: parts !== undefined && parts.length > 0 ? parts : [{ id, durationMs: 0 }], index: 0 };
    this.emit(0);
    this.playAt(0);
  }

  stop(): void {
    this.audio?.pause();
    this.attempt += 1;
    if (this.queue === null) return;
    this.queue = null;
    this.emit(0);
  }

  /** 卸载收尾（不再回调）。 */
  dispose(): void {
    this.audio?.pause();
    this.audio = null;
    this.queue = null;
    this.attempt += 1;
  }

  private ensureAudio(): AudioLike {
    if (this.audio !== null) return this.audio;
    const audio = this.deps.createAudio();
    audio.preload = 'none';
    audio.onended = () => this.advance();
    audio.onerror = () => this.advance();
    audio.ontimeupdate = () => this.onTime();
    this.audio = audio;
    return audio;
  }

  private playAt(index: number): void {
    const audio = this.audio;
    const queue = this.queue;
    const part = queue?.parts[index];
    if (audio === null || queue === null || part === undefined) return;
    queue.index = index;
    const attempt = ++this.attempt;
    audio.src = this.deps.urlOf(part.id);
    void audio.play().catch(() => {
      if (attempt !== this.attempt || this.queue !== queue) return;
      this.queue = null;
      this.emit(0);
    });
  }

  /** 这一段放完 / 放不了：还有下一段就接着放，否则收尾。 */
  private advance(): void {
    const queue = this.queue;
    if (queue === null) return;
    if (queue.index + 1 < queue.parts.length) {
      this.playAt(queue.index + 1);
      return;
    }
    this.queue = null;
    this.attempt += 1;
    this.emit(0);
  }

  private onTime(): void {
    const queue = this.queue;
    const audio = this.audio;
    if (queue === null || audio === null) return;
    if (queue.parts.length > 1) {
      this.emit(playlistProgress(queue.parts, queue.index, audio.currentTime));
      return;
    }
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    this.emit(Math.min(audio.currentTime / audio.duration, 1));
  }

  private emit(progress: number): void {
    this.deps.onChange({ playingId: this.playingId, progress });
  }
}
