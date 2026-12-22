/**
 * 前台运行时文本记忆：旁路消费持久化转写，独立模型请求，结构化事件 + 精确原文游标。
 * 不使用 brain / 普通工具执行队列；interaction-bridge 切换模型 session 时读取快照并注入 init。
 */
import { Context } from 'cordis';
import { setTimeout as delay } from 'node:timers/promises';
import type { ForegroundMemoryView } from '@cpmo/protocol';
import { ConfigurablePlugin, resolveSecret } from '../../services/configurable';
import { foregroundMemoryConfigSpec, migrateForegroundMemoryDefaults } from './config';
import { readMemoryEvents, mergeMemoryEvents, renderMemoryEvents } from './events';
import { HttpTextCompressor, type CompactInput, type TextCompressor, type HistorySummary } from './client';
import { ForegroundEventSearch, type ForegroundRetrievalResult, type RetrieveOptions } from './retrieval';
import { reindexEventFts, writeConversationEvents } from '../memory/events';
import { HttpPhotoDescriber, captionErrorCode, type PhotoDescriber } from './media-caption';

export { foregroundMemoryConfigSpec } from './config';
export type { CompactInput, TextCompressor } from './client';
export type { PhotoDescriber } from './media-caption';

declare module 'cordis' {
  interface Context { foregroundMemory: ForegroundMemoryCenter }
}

interface MemoryRow {
  session_id: string;
  namespace: string;
  version: number;
  text: string;
  cursor_id: number;
  cursor_offset: number;
  closed: number;
  updated_at: number;
  retry_at: number;
  failures: number;
  last_error: string | null;
  pending_until_id: number;
  next_compact_at: number;
}

export interface MemoryCursor {
  /** session_transcript.id；offset=0 表示该行已完整覆盖，>0 表示只覆盖该行的前 offset 个 UTF-16 码元。 */
  id: number;
  offset: number;
}

export interface PendingText {
  records: CompactInput['records'];
  through: MemoryCursor;
  chars: number;
}

export interface ForegroundMemoryOptions {
  compressor?: TextCompressor;
  /** 照片描述器（测试注入；缺省用任务模型 HTTP 请求）。 */
  describer?: PhotoDescriber;
  fetchImpl?: typeof fetch;
  /** 确定性离线测试不启动时钟，显式 tick()。 */
  autoStart?: boolean;
  now?: () => number;
}

const TEXT_ROLES = "('user', 'assistant', 'system')";
const PENDING = '(t.id > m.cursor_id OR (t.id = m.cursor_id AND m.cursor_offset > 0))';

export class ForegroundMemoryCenter extends ConfigurablePlugin<typeof foregroundMemoryConfigSpec.schema> {
  private readonly compressor: TextCompressor;
  private readonly describer: PhotoDescriber;
  private readonly injected: boolean;
  private readonly now: () => number;
  private readonly eventSearch: ForegroundEventSearch;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private running: Promise<void> | undefined;
  private compressionWork: Promise<void> | undefined;
  private readonly lifetime = new AbortController();
  private activeSession: string | undefined;
  private abort: AbortController | undefined;

  constructor(ctx: Context, options: ForegroundMemoryOptions = {}) {
    migrateForegroundMemoryDefaults(ctx.configCenter);
    super(ctx, foregroundMemoryConfigSpec);
    this.now = options.now ?? Date.now;
    this.eventSearch = new ForegroundEventSearch(ctx);
    // 事件存于统一的 memory_events：补齐迁移来的对话事件的 FTS 行（向量由记忆中心巡检补）
    try { reindexEventFts(ctx.sqlite.db); } catch { ctx.logger?.warn?.('foreground-memory: event FTS reindex failed'); }
    this.injected = options.compressor !== undefined;
    const modelSettings = () => ({
      endpoint: ctx.configCenter.get('brain', 'endpoint', ''),
      apiKey: resolveSecret(ctx.configCenter, 'brain', 'apiKey', 'BRAIN_API_KEY'),
      model: ctx.configCenter.get('brain', 'model', ''),
      maxOutputTokens: this.config.maxOutputTokens,
    });
    this.compressor = options.compressor ?? new HttpTextCompressor(modelSettings, options.fetchImpl);
    this.describer = options.describer ?? new HttpPhotoDescriber(modelSettings, options.fetchImpl);
    ctx.on('dispose', ctx.configCenter.subscribe((namespace) => { if (namespace === 'brain') this.abort?.abort(); }));
    if (options.autoStart !== false) this.schedule();
    ctx.on('dispose', async () => {
      this.stopped = true;
      clearTimeout(this.timer);
      this.lifetime.abort();
      this.abort?.abort();
      await Promise.all([this.running, this.compressionWork]);
    });
  }

  protected onConfigChanged(): void {
    // 配置切换/停用后不提交使用旧设置发起的结果。
    this.abort?.abort();
  }

  private get configured(): boolean {
    return this.injected || (this.ctx.configCenter.get<string>('brain', 'endpoint', '').trim() !== '' &&
      this.ctx.configCenter.get<string>('brain', 'model', '').trim() !== '');
  }

  private namespace(): string {
    const value = this.ctx.configCenter.getNamespace('memory').namespace;
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : 'default';
  }

  /** 会话开始固定域；不做网络请求，不依赖 memory/brain 插件。失败不反噬交互。 */
  startSession(sessionId: string, namespace?: string): void {
    if (this.stopped) return;
    try {
      this.ctx.sqlite.db.prepare(
        'INSERT OR IGNORE INTO foreground_memory (session_id, namespace, updated_at) VALUES (?, ?, ?)',
      ).run(sessionId, namespace?.trim() || this.namespace(), this.now());
    } catch {
      this.ctx.logger?.warn?.('foreground-memory: session registration failed');
    }
  }

  /** 先由 session-transcript 收束残段，再标记；下一次巡检会压缩不足阈值的尾部。 */
  endSession(sessionId: string | undefined): void {
    if (!sessionId || this.stopped) return;
    try {
      this.ctx.sqlite.db.prepare('UPDATE foreground_memory SET closed = 1 WHERE session_id = ?').run(sessionId);
    } catch {
      this.ctx.logger?.warn?.('foreground-memory: session close failed');
    }
  }

  private schedule(): void {
    this.timer = setTimeout(() => {
      void this.tick().finally(() => { if (!this.stopped) this.schedule(); });
    }, this.config.intervalMs);
    this.timer.unref?.();
  }

  /** 单独串行执行链；并发 tick 合并，不会为同一会话重复请求。所有异常只影响压缩。 */
  tick(): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped || !this.enabled) return Promise.resolve();
    this.running = this.runCycle().catch(() => {
      if (!this.stopped) this.ctx.logger?.warn?.('foreground-memory: scheduler failed');
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async runCycle(): Promise<void> {
    if (this.configured) await this.enqueueCompression(() => this.runNext());
  }

  /** 定时批次与切换补压缩共用串行链；向量由记忆中心另行补齐，不占用这条链。 */
  private enqueueCompression(work: () => Promise<void>): Promise<void> {
    const pending = this.compressionWork ? this.compressionWork.then(work) : work();
    const settled = pending.catch(() => {}).finally(() => {
      if (this.compressionWork === settled) this.compressionWork = undefined;
    });
    this.compressionWork = settled;
    return pending;
  }

  /** 在收束转写后调用：固定截止点，等在途批次完成，再补齐所有剩余文本。 */
  async flushForHandoff(sessionId: string, namespace = this.namespace(), signal?: AbortSignal,
    snapshot?: (cursor: MemoryCursor) => void): Promise<MemoryCursor> {
    const combined = AbortSignal.any([this.lifetime.signal, ...(signal ? [signal] : [])]);
    combined.throwIfAborted();
    const db = this.ctx.sqlite.db;
    const untilId = (db.prepare(`SELECT MAX(id) FROM session_transcript WHERE session_id = ?
      AND role IN ${TEXT_ROLES} AND length(trim(text)) > 0`).pluck().get(sessionId) as number | null) ?? 0;
    const work = this.enqueueCompression(async () => {
      for (;;) {
        combined.throwIfAborted();
        const row = db.prepare('SELECT * FROM foreground_memory WHERE session_id = ? AND namespace = ?')
          .get(sessionId, namespace) as MemoryRow | undefined;
        if (!row) throw new Error('foreground_memory_session_missing');
        const cursor = { id: row.cursor_id, offset: row.cursor_offset };
        const remaining = this.readBatch(sessionId, cursor, this.config.maxInputChars, untilId);
        if (!remaining.records.length) { snapshot?.(cursor); return; }
        if (!this.enabled) throw new Error('foreground_memory_disabled');
        if (!this.configured) throw new Error('foreground_memory_unconfigured');
        if (row.retry_at > this.now()) {
          await delay(row.retry_at - this.now(), undefined, { signal: combined });
          continue;
        }
        if (!row.pending_until_id) {
          row.pending_until_id = untilId;
          db.prepare('UPDATE foreground_memory SET pending_until_id = ? WHERE session_id = ?').run(untilId, sessionId);
        }
        const batch = row.pending_until_id >= untilId ? remaining
          : this.readBatch(sessionId, cursor, this.config.maxInputChars, row.pending_until_id);
        if (!batch.records.length) {
          // A previously frozen window may have no remaining rows after transcript cleanup.
          db.prepare('UPDATE foreground_memory SET pending_until_id = 0 WHERE session_id = ?').run(sessionId);
          continue;
        }
        await this.compact(row, batch, combined);
        combined.throwIfAborted();
        const current = db.prepare('SELECT version, retry_at FROM foreground_memory WHERE session_id = ?')
          .get(sessionId) as Pick<MemoryRow, 'version' | 'retry_at'> | undefined;
        // Config cancellation or an unsuccessful CAS must not cause a tight retry loop.
        if (current?.version === row.version && current.retry_at <= this.now() && this.enabled && this.configured) {
          await delay(this.config.retryMs, undefined, { signal: combined });
        }
      }
    });
    // Cancelling a queued handoff releases its caller immediately, without aborting a shared batch.
    await new Promise<void>((resolve, reject) => {
      const aborted = (): void => reject(combined.reason);
      combined.addEventListener('abort', aborted, { once: true });
      work.then(resolve, reject).finally(() => combined.removeEventListener('abort', aborted));
      if (combined.aborted) aborted();
    });
    return { id: untilId, offset: 0 };
  }

  private async runNext(): Promise<void> {
    if (this.stopped || !this.enabled || !this.configured) return;
    const now = this.now();
    const db = this.ctx.sqlite.db;
    // 从 DB 发现积压：进程重启后续跑，无易丢的内存通知队列。按 checked_at 公平轮询。
    const rows = db.prepare(`SELECT m.* FROM foreground_memory m
      WHERE m.retry_at <= ? AND EXISTS (
        SELECT 1 FROM session_transcript t WHERE t.session_id = m.session_id
        AND ${PENDING} AND t.role IN ${TEXT_ROLES} AND length(trim(t.text)) > 0
      ) ORDER BY m.checked_at, m.updated_at, m.session_id LIMIT 32`).all(now) as MemoryRow[];
    for (const row of rows) {
      db.prepare('UPDATE foreground_memory SET checked_at = ? WHERE session_id = ?').run(now, row.session_id);
      if (!row.pending_until_id) {
        if (!row.closed && now < (row.next_compact_at || row.updated_at + this.config.windowMs)) continue;
        const until = db.prepare(`SELECT MAX(id) FROM session_transcript WHERE session_id = ?
          AND role IN ${TEXT_ROLES} AND length(trim(text)) > 0`).pluck().get(row.session_id) as number;
        // Freeze the round boundary once, including across batch retries and process restarts.
        row.pending_until_id = until;
        row.next_compact_at = now + this.config.windowMs;
        db.prepare('UPDATE foreground_memory SET pending_until_id = ?, next_compact_at = ? WHERE session_id = ?')
          .run(until, row.next_compact_at, row.session_id);
      }
      const cursor = { id: row.cursor_id, offset: row.cursor_offset };
      const batch = this.readBatch(row.session_id, cursor, this.config.maxInputChars, row.pending_until_id);
      if (batch.chars === 0) continue;
      await this.compact(row, batch);
      return;
    }
  }

  /** 有界读取，长行分批但不切开代理对；未完成行用 offset 恢复，不会假装覆盖整行。 */
  private readBatch(sessionId: string, cursor: MemoryCursor, maxChars: number, untilId = Number.MAX_SAFE_INTEGER): PendingText {
    const rows = this.ctx.sqlite.db.prepare(`SELECT id, ts, role, source, text, meta_json AS meta
      FROM session_transcript WHERE session_id = ?
      AND (id > ? OR (id = ? AND ? > 0)) AND role IN ${TEXT_ROLES} AND length(trim(text)) > 0
      AND id <= ? ORDER BY id LIMIT 32`).all(sessionId, cursor.id, cursor.id, cursor.offset, untilId) as Array<{
        id: number; ts: number; role: string; source: string; text: string; meta: string | null;
      }>;
    const records: CompactInput['records'] = [];
    let through = cursor;
    let chars = 0;
    for (const row of rows) {
      const offset = row.id === cursor.id ? cursor.offset : 0;
      let end = Math.min(row.text.length, offset + maxChars - chars);
      if (end < row.text.length && /[\uD800-\uDBFF]/.test(row.text.charAt(end - 1))) end -= 1;
      if (end <= offset) break;
      const text = row.text.slice(offset, end);
      records.push({ ...row, offset, text });
      chars += text.length;
      through = { id: row.id, offset: end === row.text.length ? 0 : end };
      if (end < row.text.length || chars >= maxChars) break;
    }
    return { records, through, chars };
  }

  private async compact(row: MemoryRow, batch: PendingText, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const config = this.config;
    const abort = new AbortController();
    this.abort = abort;
    const cancelledByCaller = (): void => abort.abort(signal?.reason);
    signal?.addEventListener('abort', cancelledByCaller, { once: true });
    this.activeSession = row.session_id;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; abort.abort(); }, config.timeoutMs);
    timeout.unref?.();
    let onAbort: () => void = () => {};
    try {
      // 同时防御不遵守 AbortSignal 的注入实现：停用/卸载后执行链仍能立即释放。
      const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error('compression_cancelled'));
        abort.signal.addEventListener('abort', onAbort, { once: true });
      });
      const stored = readMemoryEvents(this.ctx.sqlite.db, row.session_id);
      const input: CompactInput = { history: this.readHistory(row.session_id), records: batch.records, maxSummaryChars: config.maxSummaryChars };
      const output = await Promise.race([this.compressor.compress(input, abort.signal), cancelled]);
      if (this.stopped || abort.signal.aborted || !this.enabled) return;
      const { events, summary, changedIds } = mergeMemoryEvents(output, input, stored);
      // 事件集与游标同一事务；CAS 失败不改任何事件，避免迟到响应覆盖新版本。
      const db = this.ctx.sqlite.db;
      let committed = false;
      db.transaction(() => {
        const result = db.prepare(`UPDATE foreground_memory SET
          text = '', cursor_id = ?, cursor_offset = ?, version = version + 1,
          updated_at = ?, retry_at = 0, failures = 0, last_error = NULL, pending_until_id = ?
          WHERE session_id = ? AND version = ?`).run(
          batch.through.id, batch.through.offset, this.now(),
          batch.through.id === row.pending_until_id && batch.through.offset === 0 ? 0 : row.pending_until_id,
          row.session_id, row.version,
        );
        if (result.changes !== 1) return;
        // 写进统一的 memory_events（与后台事件同表、同命名空间，FTS 同事务）
        writeConversationEvents(db, row.namespace, row.session_id,
          events.flatMap((event, position) => (changedIds.includes(event.id) ? [{ event, position }] : [])), this.now());
        committed = true;
        db.prepare(`INSERT INTO foreground_memory_summaries
          (session_id, version, summary, event_ids_json, from_id, from_offset, through_id, through_offset, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.session_id, row.version + 1, summary, JSON.stringify(changedIds),
          row.cursor_id, row.cursor_offset, batch.through.id, batch.through.offset, this.now());
      })();
      // 新事件的向量由记忆中心异步补（不阻塞压缩链与切换）
      if (committed && changedIds.length > 0) this.ctx.get('memory')?.scheduleEventVectors();
    } catch (error) {
      if (this.stopped || (abort.signal.aborted && !timedOut)) return;
      // 只持久化已知错误码，避免模型服务错误正文泄露原文或鉴权信息。
      const message = error instanceof Error ? error.message : '';
      const code = timedOut ? 'compression_timeout' : /^compression_(http_\d{3}|invalid_summary|invalid_events|invalid_sources|incomplete_response|invalid_response)$/.test(message)
        ? message : 'compression_failed';
      const delay = Math.min(300_000, config.retryMs * 2 ** Math.min(row.failures, 5));
      this.ctx.sqlite.db.prepare(`UPDATE foreground_memory SET failures = failures + 1, retry_at = ?, last_error = ?
        WHERE session_id = ? AND version = ?`).run(this.now() + delay, code, row.session_id, row.version);
      this.ctx.logger?.warn?.('foreground-memory: %s (session %s)', code, row.session_id);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', cancelledByCaller);
      abort.signal.removeEventListener('abort', onAbort);
      this.abort = undefined;
      this.activeSession = undefined;
    }
  }

  private view(row: MemoryRow): ForegroundMemoryView {
    const events = readMemoryEvents(this.ctx.sqlite.db, row.session_id);
    return {
      sessionId: row.session_id, namespace: row.namespace, version: row.version, schemaVersion: 1, events, text: renderMemoryEvents(events),
      summaries: this.ctx.sqlite.db.prepare(`SELECT version, summary, created_at AS createdAt FROM foreground_memory_summaries
        WHERE session_id = ? ORDER BY version DESC LIMIT 20`).all(row.session_id) as ForegroundMemoryView['summaries'],
      cursor: { id: row.cursor_id, offset: row.cursor_offset }, closed: row.closed !== 0,
      updatedAt: row.updated_at, retryAt: row.retry_at, failures: row.failures,
      status: !this.enabled ? 'disabled' : !this.configured ? 'unconfigured' : this.activeSession === row.session_id
        ? 'compressing' : row.retry_at > this.now() ? 'retrying' : 'idle',
      ...(row.last_error ? { lastError: row.last_error } : {}),
    };
  }

  private readHistory(sessionId: string): HistorySummary[] {
    const rows = this.ctx.sqlite.db.prepare(`SELECT version, summary, event_ids_json FROM foreground_memory_summaries
      WHERE session_id = ? AND summary <> '' ORDER BY version DESC LIMIT ?`)
      .all(sessionId, this.config.historySummaryLimit) as Array<{ version: number; summary: string; event_ids_json: string }>;
    const selected: HistorySummary[] = [];
    for (const row of rows) {
      const item = { version: row.version, summary: row.summary, eventIds: JSON.parse(row.event_ids_json) as string[] };
      if (JSON.stringify([...selected, item]).length > this.config.maxHistoryChars) continue;
      selected.push(item);
    }
    return selected.reverse();
  }

  get(sessionId: string, namespace = this.namespace()): ForegroundMemoryView | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM foreground_memory WHERE session_id = ? AND namespace = ?')
      .get(sessionId, namespace) as MemoryRow | undefined;
    return row ? this.view(row) : undefined;
  }

  list(namespace = this.namespace()): ForegroundMemoryView[] {
    return (this.ctx.sqlite.db.prepare('SELECT * FROM foreground_memory WHERE namespace = ? ORDER BY updated_at DESC LIMIT 20')
      .all(namespace) as MemoryRow[]).map((row) => this.view(row));
  }

  retrieve(query: string, namespace = this.namespace(), signal?: AbortSignal, options?: RetrieveOptions): Promise<ForegroundRetrievalResult> {
    if (!this.enabled || this.stopped) return Promise.reject(new Error('foreground_memory_disabled'));
    const trimmed = query.trim();
    if (!trimmed || trimmed.length > 1000) return Promise.reject(new Error('invalid_memory_query'));
    return this.eventSearch.retrieve(trimmed, namespace, signal, options);
  }

  /** 照片进入记忆是否开启（插件开关与 photoCaptionEnabled 同时为真）。 */
  get photoCaptionEnabled(): boolean {
    return this.enabled && !this.stopped && this.config.photoCaptionEnabled;
  }

  /**
   * 照片 → 描述文本（任务模型看图）。不占压缩串行链、不阻塞交互；单次请求，失败不重试。
   * 返回 { text } 或 { error: 已知错误码 }，永不抛错（调用方据此写「内容未识别」行）。
   */
  async describePhoto(jpeg: Buffer, signal?: AbortSignal): Promise<{ text: string } | { error: string }> {
    if (!this.photoCaptionEnabled) return { error: 'caption_disabled' };
    let timedOut = false;
    const timeout = AbortSignal.timeout(this.config.photoCaptionTimeoutMs);
    timeout.addEventListener('abort', () => { timedOut = true; }, { once: true });
    const combined = AbortSignal.any([this.lifetime.signal, timeout, ...(signal ? [signal] : [])]);
    try {
      return { text: await this.describer.describe(jpeg, combined) };
    } catch (error) {
      const code = captionErrorCode(error, timedOut);
      if (!this.stopped) this.ctx.logger?.warn?.('foreground-memory: photo caption failed (%s)', code);
      return { error: code };
    }
  }

  /** 单页读取：固定当前事件快照 + 一批未覆盖原文；通过 through 分页，不隐式截断尾部。 */
  readTail(sessionId: string, cursor?: MemoryCursor, namespace = this.namespace()): PendingText | undefined {
    const snapshot = this.get(sessionId, namespace);
    if (!snapshot) return undefined;
    return this.readBatch(sessionId, cursor ?? snapshot.cursor, this.config.maxInputChars);
  }
}

export const name = 'foreground-memory';
export const inject = ['sqlite', 'configCenter', 'configRegistry'];
export function apply(ctx: Context, options: ForegroundMemoryOptions = {}): void {
  ctx.provide('foregroundMemory', new ForegroundMemoryCenter(ctx, options));
}
