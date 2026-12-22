import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { Context } from 'cordis';
import { z } from 'zod';
import { DEFAULT_DATA_DIR } from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import type { ConfigService } from '../../services/config';

/**
 * L0 原始存档：把送进前台模型的原始数据（模型连接实际收发的 wire 帧，含音频、每帧画面、模型输出）无损写到
 * 数据目录 foreground-l0/<会话 ID>/。默认开启；总量受 maxTotalMB 约束，超出时从最旧的分段删起（正在写的分段不删）。
 *
 * - 分段：每段一对 events + media 文件，写满 segmentBytes（默认 64 MiB）换下一段。第一段沿用 events.jsonl / media.bin，
 *   之后是 events-000002.jsonl / media-000002.bin……媒体引用的 file 字段指明所在分段；
 * - 淘汰：按分段最后写入时间从旧到新删，删到总量回到上限以内；一个会话的分段全被删掉后连目录一起删；
 * - 读取：restoreArchivePayload 按引用还原单条记录；readFrames 按时间窗取模型输入里的图像帧（后台 view_memory_media 用）。
 */
export const foregroundArchiveConfigSpec = defineConfigSpec({
  namespace: 'foreground-archive',
  label: '前台原始存档（L0）',
  description: '把送进前台模型的原始数据（音频、每帧画面、模型输出）无损写到数据目录 foreground-l0/<会话 ID>/；超出空间上限时从最旧的删起。',
  schema: z.object({
    enabled: z.boolean(),
    maxTotalMB: z.number().int().min(100).max(1_048_576),
    channels: z.enum(['model', 'all'] as const),
  }),
  defaults: { enabled: true, maxTotalMB: 4096, channels: 'model' as 'model' | 'all' },
  uiHints: {
    enabled: {
      label: '启用原始存档',
      help: '默认开。每场会话送进前台模型的原始数据（麦克风音频、每帧画面、模型输出）无损存到本机 foreground-l0/<会话 ID>/，' +
        '后台任务模型可以按时间取回其中的画面帧来看；删除会话时一并删除。关闭只影响之后的会话，已存的按空间上限照常淘汰。',
      tier: 'common',
    },
    maxTotalMB: {
      label: '存档空间上限（MB）',
      help: '全部会话的存档合计上限。超出时按写入时间从最旧的分段删起（每段约 64 MB），正在写入的分段不删。开画面约 0.3 GB/小时。',
      tier: 'common',
    },
    channels: {
      label: '存档范围',
      help: 'model＝只存前台模型连接实际收发的原始帧（默认）；all＝另存浏览器侧的交互消息（与模型帧有重复，占用约翻倍，用于排查）。',
      tier: 'advanced',
    },
  },
});

/** 旧版（≤0.2.x）种子默认 enabled=false 且用户没动过：升级为新默认 true。用户主动关过（版本 >1）或配置文件写了的不动。 */
export function migrateForegroundArchiveDefaults(service: ConfigService): void {
  if (!service.hasFile('foreground-archive', 'enabled') && service.dbVersion('foreground-archive', 'enabled') === 1 &&
      service.getDb('foreground-archive', 'enabled') === false) service.migrateValue('foreground-archive', 'enabled', true);
}

class ForegroundArchiveSettings extends ConfigurablePlugin<typeof foregroundArchiveConfigSpec.schema> {
  constructor(ctx: Context, private readonly onChange: () => void) {
    super(ctx, foregroundArchiveConfigSpec);
  }

  protected override onConfigChanged(): void {
    this.onChange?.();
  }
}

export interface ArchiveRecord {
  id: string;
  ts: number;
  sessionId: string;
  channel: 'interaction' | 'model';
  direction: 'in' | 'out';
  generation: number;
  payload: unknown;
  media: Array<{ path: Array<string | number>; file: string; offset: number; length: number }>;
}

/** readFrames 取回的一帧图像。 */
export interface ArchiveFrame {
  ts: number;
  mime: 'image/jpeg' | 'image/png';
  bytes: Buffer;
}

interface SessionWriter {
  chain: Promise<void>;
  pendingBytes: number;
  /** 当前分段号（1 起）。 */
  segment: number;
  /** 当前分段 media 文件的写入偏移。 */
  offset: number;
  /** 当前分段已写字节（events + media）。 */
  segmentBytes: number;
  initialized: boolean;
  error?: string;
}

interface SegmentInfo {
  sessionId: string;
  segment: number;
  bytes: number;
  /** 最后写入时间（淘汰顺序）。 */
  lastWrite: number;
}

const SESSION_ID_RE = /^[a-zA-Z0-9_-]+$/;
const SEGMENT_FILE_RE = /^(events|media)(?:-(\d{6}))?\.(jsonl|bin)$/;
const DEFAULT_SEGMENT_BYTES = 64 * 1024 * 1024;
const MB = 1024 * 1024;

export function segmentFiles(segment: number): { events: string; media: string } {
  if (segment <= 1) return { events: 'events.jsonl', media: 'media.bin' };
  const n = String(segment).padStart(6, '0');
  return { events: `events-${n}.jsonl`, media: `media-${n}.bin` };
}

function segmentOf(file: string): number | undefined {
  const match = SEGMENT_FILE_RE.exec(file);
  if (match === null) return undefined;
  if ((match[1] === 'events') !== (match[3] === 'jsonl')) return undefined;
  return match[2] === undefined ? 1 : Number(match[2]);
}

function sniffImage(bytes: Buffer): ArchiveFrame['mime'] | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  return undefined;
}

async function readRange(file: fs.FileHandle, offset: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const result = await file.read(bytes, read, length - read, offset + read);
    if (!result.bytesRead) throw new Error('incomplete_archive_media');
    read += result.bytesRead;
  }
  return bytes;
}

declare module 'cordis' { interface Context { foregroundArchive: ForegroundArchive } }

export interface ForegroundArchiveOptions {
  root?: string;
  maxPendingBytes?: number;
  enabled?: () => boolean;
  /** 存档总量上限（字节）；不给 = 不限。 */
  maxTotalBytes?: () => number | undefined;
  /** 只存模型通道（'model'）还是全部（'all'，直接构造时的缺省）。 */
  channels?: () => 'model' | 'all';
  /** 分段大小（字节，测试可调小）。 */
  segmentBytes?: number;
}

/** Lossless payload journal and binary media, independent of VAD and diagnostic retention. */
export class ForegroundArchive {
  private readonly writers = new Map<string, SessionWriter>();
  private readonly runId = randomUUID();
  private sequence = 0;
  private stopped = false;
  private readonly errorWrites = new Set<Promise<void>>();
  /** 分段台账（key = sessionId/segment）；首次写入前扫描一次磁盘。 */
  private readonly segments = new Map<string, SegmentInfo>();
  private totalBytes = 0;
  private scanned: Promise<void> | undefined;
  private quotaChain: Promise<void> = Promise.resolve();
  readonly root: string;
  private readonly maxPendingBytes: number;
  private readonly segmentLimit: number;
  /** 是否记录（插件装载时接 foreground-archive.enabled；直接构造时恒开）。 */
  private readonly enabled: () => boolean;
  private readonly maxTotalBytes: () => number | undefined;
  private readonly channels: () => 'model' | 'all';

  constructor(private readonly ctx: Context, options: ForegroundArchiveOptions = {}) {
    this.root = path.resolve(options.root ?? path.join(DEFAULT_DATA_DIR, 'foreground-l0'));
    this.maxPendingBytes = options.maxPendingBytes ?? 64 * 1024 * 1024;
    this.segmentLimit = options.segmentBytes ?? DEFAULT_SEGMENT_BYTES;
    this.enabled = options.enabled ?? (() => true);
    this.maxTotalBytes = options.maxTotalBytes ?? (() => undefined);
    this.channels = options.channels ?? (() => 'all');
    ctx.on('dispose', async () => { this.stopped = true; await this.flush(); });
  }

  status(sessionId: string): { pendingBytes: number; error?: string } {
    const writer = this.writers.get(sessionId);
    return { pendingBytes: writer?.pendingBytes ?? 0, ...(writer?.error ? { error: writer.error } : {}) };
  }

  /** 当前存档总字节（台账口径；首次写入或 usage() 前会扫描磁盘）。 */
  async usage(): Promise<{ totalBytes: number; segments: number; sessions: number }> {
    await this.ensureScanned();
    return { totalBytes: this.totalBytes, segments: this.segments.size, sessions: new Set([...this.segments.values()].map((s) => s.sessionId)).size };
  }

  record(sessionId: string | undefined, channel: ArchiveRecord['channel'], direction: ArchiveRecord['direction'], payload: unknown, generation = 0): void {
    if (!sessionId || this.stopped || !this.enabled()) return;
    if (channel === 'interaction' && this.channels() === 'model') return;
    if (!SESSION_ID_RE.test(sessionId)) throw new Error('invalid_archive_session_id');
    let writer = this.writers.get(sessionId);
    if (!writer) {
      writer = { chain: Promise.resolve(), pendingBytes: 0, segment: 1, offset: 0, segmentBytes: 0, initialized: false };
      this.writers.set(sessionId, writer);
    }
    if (writer.error) return;
    // Snapshot before callers mutate buffers; filesystem work runs on a separate async chain.
    const json = JSON.stringify(payload);
    const bytes = Buffer.byteLength(json);
    const id = `${this.runId}:${++this.sequence}`;
    const ts = Date.now();
    const dir = path.join(this.root, sessionId);
    const state = writer;
    if (state.pendingBytes + bytes > this.maxPendingBytes) {
      this.fail(state, dir, 'archive_queue_overflow');
      return;
    }
    state.pendingBytes += bytes;
    state.chain = state.chain.then(async () => {
      if (state.error === 'archive_write_failed') return;
      if (!state.initialized) {
        await this.ensureScanned();
        await fs.mkdir(dir, { recursive: true });
        // 进程重启后接着最新分段写
        const existing = (await fs.readdir(dir)).map(segmentOf).filter((n): n is number => n !== undefined);
        state.segment = existing.length > 0 ? Math.max(...existing) : 1;
        await this.openSegment(state, dir);
        state.initialized = true;
      }
      if (state.segmentBytes >= this.segmentLimit) {
        state.segment += 1;
        await this.openSegment(state, dir);
      }
      const files = segmentFiles(state.segment);
      // 新分段（含淘汰掉当前分段后、会话目录已被删的情况）先确保目录在
      if (state.segmentBytes === 0) await fs.mkdir(dir, { recursive: true });
      const record: ArchiveRecord = { id, ts, sessionId, channel, direction, generation, payload: JSON.parse(json), media: [] };
      const chunks: Buffer[] = [];
      const extract = (value: unknown, keys: Array<string | number>, mediaField = false): unknown => {
        if (typeof value === 'string' && value.length > 0 && mediaField) {
          const raw = Buffer.from(value, 'base64');
          // Noncanonical/unknown strings stay verbatim in JSON, so reconstruction is exact.
          if (raw.toString('base64') !== value) return value;
          record.media.push({ path: keys, file: files.media, offset: state.offset, length: raw.length });
          state.offset += raw.length;
          chunks.push(raw);
          return null;
        }
        if (Array.isArray(value)) return value.map((child, index) => extract(child, [...keys, index], mediaField));
        if (value && typeof value === 'object') {
          const object = value as Record<string, unknown>;
          // 媒体键：v3 / 交互面老键 + semantic-v4（append 的 audio_base64、fc=false 垫片 voice.*_base64、
          // init 音频引用 {source:'base64', format:'wav', data}）——媒体进 media 文件，不内联进 events
          return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, extract(child, [...keys, key],
            ['audio', 'pcm', 'pcm16', 'jpeg', 'payload_b64', 'video_frames', 'audio_data'].includes(key) || key.endsWith('_b64') ||
            key.endsWith('_base64') || (key === 'data' && (object.type === 'image.input' || object.source === 'base64')))]));
        }
        return value;
      };
      record.payload = extract(record.payload, []);
      const media = chunks.length ? Buffer.concat(chunks) : undefined;
      if (media) await fs.appendFile(path.join(dir, files.media), media);
      const line = `${JSON.stringify(record)}\n`;
      await fs.appendFile(path.join(dir, files.events), line);
      const written = (media?.length ?? 0) + Buffer.byteLength(line);
      state.segmentBytes += written;
      this.noteWrite(sessionId, state.segment, written);
    }).catch(() => this.fail(state, dir, 'archive_write_failed')).finally(() => {
      state.pendingBytes -= bytes;
      this.scheduleQuota();
    });
  }

  /** 打开（或接续）当前分段：media 偏移与分段已写字节从磁盘读。 */
  private async openSegment(state: SessionWriter, dir: string): Promise<void> {
    const files = segmentFiles(state.segment);
    const size = async (file: string): Promise<number> => (await fs.stat(path.join(dir, file)).catch(() => ({ size: 0 }))).size;
    state.offset = await size(files.media);
    state.segmentBytes = state.offset + await size(files.events);
  }

  private noteWrite(sessionId: string, segment: number, bytes: number): void {
    const key = `${sessionId}/${segment}`;
    const info = this.segments.get(key) ?? { sessionId, segment, bytes: 0, lastWrite: 0 };
    info.bytes += bytes;
    info.lastWrite = Date.now();
    this.segments.set(key, info);
    this.totalBytes += bytes;
  }

  private ensureScanned(): Promise<void> {
    this.scanned ??= this.scan().catch(() => undefined);
    return this.scanned;
  }

  /** 扫一遍存档根目录建分段台账（之后靠写入路径增量维护）。 */
  private async scan(): Promise<void> {
    const sessions = await fs.readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const entry of sessions) {
      if (!entry.isDirectory() || !SESSION_ID_RE.test(entry.name)) continue;
      const dir = path.join(this.root, entry.name);
      for (const file of await fs.readdir(dir).catch(() => [] as string[])) {
        const segment = segmentOf(file);
        if (segment === undefined) continue;
        const stat = await fs.stat(path.join(dir, file)).catch(() => undefined);
        if (stat === undefined) continue;
        const key = `${entry.name}/${segment}`;
        const info = this.segments.get(key) ?? { sessionId: entry.name, segment, bytes: 0, lastWrite: 0 };
        info.bytes += stat.size;
        info.lastWrite = Math.max(info.lastWrite, stat.mtimeMs);
        this.segments.set(key, info);
        this.totalBytes += stat.size;
      }
    }
  }

  /** 立即按当前上限淘汰（上限调小、启动时调用）。 */
  async trim(): Promise<void> {
    await this.ensureScanned();
    this.scheduleQuota();
    await this.quotaChain;
  }

  private scheduleQuota(): void {
    const limit = this.maxTotalBytes();
    if (limit === undefined || this.totalBytes <= limit) return;
    this.quotaChain = this.quotaChain.then(() => this.enforceQuota()).catch(() => undefined);
  }

  /**
   * 超上限：按最后写入时间从旧到新删分段，直到回到上限以内。正在写入的分段（会话写入器的当前分段且有在途写入）跳过；
   * 写入器的当前分段若被删，下次写入换新分段（删除排进该会话的写入链，不与写入交错）。
   */
  private async enforceQuota(): Promise<void> {
    await this.ensureScanned();
    const limit = this.maxTotalBytes();
    if (limit === undefined) return;
    const ordered = [...this.segments.values()].sort((a, b) => a.lastWrite - b.lastWrite || a.segment - b.segment);
    for (const info of ordered) {
      if (this.totalBytes <= limit) return;
      const writer = this.writers.get(info.sessionId);
      const current = writer !== undefined && writer.initialized && writer.segment === info.segment;
      if (current && writer.pendingBytes > 0) continue;
      if (writer !== undefined) {
        const state = writer;
        const done = state.chain.then(async () => {
          await this.deleteSegment(info);
          if (state.segment === info.segment) {
            state.segment += 1;
            state.offset = 0;
            state.segmentBytes = 0;
          }
        });
        state.chain = done.catch(() => undefined);
        await done.catch(() => undefined);
      } else {
        await this.deleteSegment(info).catch(() => undefined);
      }
    }
  }

  private async deleteSegment(info: SegmentInfo): Promise<void> {
    const key = `${info.sessionId}/${info.segment}`;
    if (!this.segments.has(key)) return;
    const dir = path.join(this.root, info.sessionId);
    const files = segmentFiles(info.segment);
    await fs.rm(path.join(dir, files.events), { force: true });
    await fs.rm(path.join(dir, files.media), { force: true });
    this.segments.delete(key);
    this.totalBytes -= info.bytes;
    this.ctx.logger?.info?.('foreground-archive: 超出空间上限，删除最旧分段 %s#%d（%d MB）', info.sessionId, info.segment, Math.round(info.bytes / MB));
    const rest = (await fs.readdir(dir).catch(() => [] as string[])).filter((file) => segmentOf(file) !== undefined);
    if (rest.length === 0 && ![...this.segments.values()].some((s) => s.sessionId === info.sessionId)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  private fail(writer: SessionWriter, dir: string, code: string): void {
    if (writer.error) return;
    writer.error = code;
    this.ctx.logger?.error?.('foreground-archive: %s (%s)', code, path.basename(dir));
    const write = (async () => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, 'ERROR.json'), JSON.stringify({ code, ts: Date.now() }));
    })().catch(() => {}).finally(() => this.errorWrites.delete(write));
    this.errorWrites.add(write);
  }

  async flush(sessionId?: string): Promise<void> {
    const writers = sessionId ? [this.writers.get(sessionId)].filter((writer): writer is SessionWriter => !!writer) : [...this.writers.values()];
    await Promise.all(writers.map((writer) => writer.chain));
    await Promise.all(this.errorWrites);
    await this.quotaChain;
  }

  /** 删除会话时删掉它的存档目录（等在途写入落完；与开关无关，关着时也删以前存下的）。会话 id 不合法就跳过。 */
  async remove(sessionId: string): Promise<void> {
    if (!SESSION_ID_RE.test(sessionId)) return;
    await this.flush(sessionId);
    this.writers.delete(sessionId);
    await fs.rm(path.join(this.root, sessionId), { recursive: true, force: true });
    for (const [key, info] of this.segments) {
      if (info.sessionId !== sessionId) continue;
      this.segments.delete(key);
      this.totalBytes -= info.bytes;
    }
  }

  /**
   * 按时间窗取模型输入里的图像帧（JPEG / PNG，按字节头识别）：在 [from, to] 内均匀挑至多 limit 帧（时间升序）。
   * 只读模型通道的输入方向；会话目录不存在或已被淘汰时返回空数组。
   */
  async readFrames(sessionId: string, window: { from: number; to: number; limit: number }): Promise<ArchiveFrame[]> {
    if (!SESSION_ID_RE.test(sessionId)) return [];
    await this.flush(sessionId);
    const dir = path.join(this.root, sessionId);
    const segmentsOnDisk = [...new Set((await fs.readdir(dir).catch(() => [] as string[])).map(segmentOf).filter((n): n is number => n !== undefined))]
      .sort((a, b) => a - b);
    const candidates: Array<{ ts: number; file: string; offset: number; length: number }> = [];
    for (const segment of segmentsOnDisk) {
      const files = segmentFiles(segment);
      const stat = await fs.stat(path.join(dir, files.events)).catch(() => undefined);
      if (stat === undefined || stat.mtimeMs < window.from - 1000) continue; // 分段最后写入早于窗口：整段跳过
      const lines = readline.createInterface({ input: createReadStream(path.join(dir, files.events)), crlfDelay: Infinity });
      for await (const line of lines) {
        if (line === '') continue;
        let record: ArchiveRecord;
        try { record = JSON.parse(line) as ArchiveRecord; } catch { continue; }
        if (record.ts < window.from) continue;
        if (record.ts > window.to) break;
        if (record.channel !== 'model' || record.direction !== 'in') continue;
        for (const ref of record.media) {
          const key = String(ref.path[ref.path.length - 1]);
          const imageLike = ref.path.includes('video_frames') || key === 'jpeg' || key === 'data' || key.includes('image') || key.includes('frame');
          if (imageLike && ref.length > 0) candidates.push({ ts: record.ts, file: ref.file, offset: ref.offset, length: ref.length });
        }
      }
    }
    if (candidates.length === 0) return [];
    const frames: ArchiveFrame[] = [];
    const handles = new Map<string, fs.FileHandle>();
    try {
      const open = async (file: string): Promise<fs.FileHandle> => {
        let handle = handles.get(file);
        if (handle === undefined) {
          handle = await fs.open(path.join(dir, file), 'r');
          handles.set(file, handle);
        }
        return handle;
      };
      // 先按字节头筛出真正的图像，再均匀抽样
      const images: Array<{ ts: number; file: string; offset: number; length: number; mime: ArchiveFrame['mime'] }> = [];
      for (const candidate of candidates) {
        if (segmentOf(candidate.file) === undefined) continue;
        const head = await readRange(await open(candidate.file), candidate.offset, Math.min(8, candidate.length)).catch(() => undefined);
        const mime = head === undefined ? undefined : sniffImage(head);
        if (mime !== undefined) images.push({ ...candidate, mime });
      }
      const limit = Math.max(1, window.limit);
      const picked = images.length <= limit
        ? images
        : Array.from({ length: limit }, (_, i) => images[Math.round((i * (images.length - 1)) / Math.max(1, limit - 1))]!);
      for (const image of picked) {
        const bytes = await readRange(await open(image.file), image.offset, image.length).catch(() => undefined);
        if (bytes !== undefined) frames.push({ ts: image.ts, mime: image.mime, bytes });
      }
    } finally {
      for (const handle of handles.values()) await handle.close().catch(() => undefined);
    }
    return frames;
  }
}

/** Resolve a journal row without loading the complete media stream. */
export async function restoreArchivePayload(sessionDir: string, record: ArchiveRecord): Promise<unknown> {
  let payload = JSON.parse(JSON.stringify(record.payload));
  if (!record.media.length) return payload;
  const handles = new Map<string, fs.FileHandle>();
  try {
    for (const ref of record.media) {
      if (segmentOf(ref.file) === undefined || !ref.file.startsWith('media') || !Number.isSafeInteger(ref.length) || ref.length < 0 ||
        !Number.isSafeInteger(ref.offset) || ref.offset < 0) throw new Error('invalid_archive_reference');
      let file = handles.get(ref.file);
      if (file === undefined) {
        file = await fs.open(path.join(sessionDir, ref.file), 'r');
        handles.set(ref.file, file);
      }
      const bytes = await readRange(file, ref.offset, ref.length);
      if (!ref.path.length) payload = bytes.toString('base64');
      else {
        let parent = payload;
        for (const key of ref.path.slice(0, -1)) {
          if (!parent || !Object.hasOwn(parent, key)) throw new Error('invalid_archive_reference');
          parent = parent[key];
        }
        const last = ref.path[ref.path.length - 1]!;
        if (!parent || !Object.hasOwn(parent, last)) throw new Error('invalid_archive_reference');
        Object.defineProperty(parent, last, { value: bytes.toString('base64'), writable: true, enumerable: true, configurable: true });
      }
    }
    return payload;
  } finally {
    for (const handle of handles.values()) await handle.close().catch(() => undefined);
  }
}

export const name = 'foreground-archive';
export const inject = ['configCenter', 'configRegistry'];
export function apply(ctx: Context, options: { root?: string; maxPendingBytes?: number; segmentBytes?: number } = {}): void {
  migrateForegroundArchiveDefaults(ctx.configCenter);
  let archive: ForegroundArchive | undefined;
  const settings = new ForegroundArchiveSettings(ctx, () => {
    // 上限调小立即按新上限淘汰
    void archive?.trim().catch(() => undefined);
  });
  archive = new ForegroundArchive(ctx, {
    ...options,
    enabled: () => settings.config.enabled,
    maxTotalBytes: () => settings.config.maxTotalMB * MB,
    channels: () => settings.config.channels,
  });
  ctx.provide('foregroundArchive', archive);
  // 启动时按上限清一次（上次运行可能在上限调小后退出）
  void archive.trim().catch(() => undefined);
}
