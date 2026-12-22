/**
 * retrieve_memory 的检索：v36 起对话事件与后台事件同在 memory_events，一处检索两边都能命中。
 * 记忆中心在场时走它的混合检索（标题 + 摘要 BM25 + 当前向量模型的向量路，RRF 融合）；缺席时只走 BM25。
 * 命中的对话事件回查原文区间（session_transcript）；没有原文区间的事件（后台任务 / 工具写入）带摘要。
 */
import { Context } from 'cordis';
import type { MemoryEvent, MemoryEventView, ForegroundMemoryMediaRef } from '@cpmo/protocol';
import { searchEvents } from '../memory/events';
import type {} from '../memory';

const TOP_K = 3;

export interface RetrievedEvent {
  eventId: string;
  /** 由哪次语音会话压缩出；后台任务 / 工具写入的事件为 null。 */
  sessionId: string | null;
  title: string;
  status: MemoryEvent['status'];
  time: string | null;
  original: Array<{ sessionId: string; recordId: number; start: number; end: number; role: string; source: string; ts: number; text: string }>;
  unavailableSources: Array<{ sessionId: string; recordId: number; start: number; end: number }>;
  originalUnavailable: boolean;
  /** 关联的照片 / 录音段引用（没有则空数组）。 */
  media: ForegroundMemoryMediaRef[];
  kind?: MemoryEvent['kind'];
  /** withSummary 时总带；否则只在事件没有原文区间时带（原文才是对话事件的正文）。 */
  summary?: string;
}

export interface RetrieveOptions {
  /** 结果附带事件类型与摘要。 */
  withSummary?: boolean;
  /** 候选条数（默认 3，最多 10）。 */
  topK?: number;
}

export interface ForegroundRetrievalResult {
  mode: 'hybrid' | 'bm25';
  events: RetrievedEvent[];
}

export class ForegroundEventSearch {
  constructor(private readonly ctx: Context) {}

  async retrieve(query: string, namespace: string, signal?: AbortSignal, options: RetrieveOptions = {}): Promise<ForegroundRetrievalResult> {
    const topK = Math.min(10, Math.max(1, options.topK ?? TOP_K));
    signal?.throwIfAborted();
    const memory = this.ctx.get('memory');
    const search: Promise<{ mode: 'hybrid' | 'bm25'; events: MemoryEventView[] }> = memory !== undefined
      ? memory.searchEventsHybrid(query, topK, namespace, signal)
      : Promise.resolve({ mode: 'bm25', events: searchEvents(this.ctx.sqlite.db, namespace, query, topK) });
    // 工具管道取消要立即释放（不依赖向量模型实现是否遵守 AbortSignal）
    let onAbort = (): void => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal?.reason);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    let found: { mode: 'hybrid' | 'bm25'; events: MemoryEventView[] };
    try {
      found = signal !== undefined ? await Promise.race([search, cancelled]) : await search;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.throwIfAborted();
    return { mode: found.mode, events: found.events.map((event) => this.original(event, options)) };
  }

  private original(event: MemoryEventView, options: RetrieveOptions): RetrievedEvent {
    const ranges = event.sources.flatMap((source) => (source.type === 'transcript' ? [source] : []))
      .map(({ sessionId, recordId, start, end }) => ({ sessionId, recordId, start, end }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.recordId - b.recordId || a.start - b.start || a.end - b.end);
    const result: RetrievedEvent = {
      eventId: event.id, sessionId: event.sessionId ?? null, title: event.title, status: event.status, time: event.time,
      original: [], unavailableSources: [], originalUnavailable: false, media: event.media ?? [],
      ...(options.withSummary ? { kind: event.kind } : {}),
      ...(options.withSummary || ranges.length === 0 ? { summary: event.summary } : {}),
    };
    const get = this.ctx.sqlite.db.prepare('SELECT role, source, ts, text FROM session_transcript WHERE id = ? AND session_id = ?');
    for (const range of ranges) {
      const row = get.get(range.recordId, range.sessionId) as { role: string; source: string; ts: number; text: string } | undefined;
      if (!row || range.end > row.text.length) {
        result.unavailableSources.push(range);
        result.originalUnavailable = true;
      } else {
        result.original.push({ ...range, ...row, text: row.text.slice(range.start, range.end) });
      }
    }
    if (event.legacySource) result.originalUnavailable = true;
    return result;
  }
}
