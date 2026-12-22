import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import {
  foregroundMemoryChangesSchema,
  foregroundMemoryEventSchema,
  type ForegroundMemoryEvent,
  type ForegroundMemoryMediaRef,
} from '@cpmo/protocol';
import type { CompactInput } from './client';
import { readConversationEvents } from '../memory/events';

/** 本会话压缩出的事件（v36 起存于统一的 memory_events）。 */
export function readMemoryEvents(db: Database.Database, sessionId: string): ForegroundMemoryEvent[] {
  return readConversationEvents(db, sessionId);
}

/** 转写行 meta 里的多模态素材：照片描述行带 photoId，语音识别行带 utteranceIds。 */
function mediaOfRecord(meta: string | null): ForegroundMemoryMediaRef[] {
  if (meta === null) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(meta); } catch { return []; }
  if (parsed === null || typeof parsed !== 'object') return [];
  const { photoId, utteranceIds } = parsed as { photoId?: unknown; utteranceIds?: unknown };
  const refs: ForegroundMemoryMediaRef[] = [];
  if (typeof photoId === 'string' && photoId !== '') refs.push({ type: 'photo', id: photoId });
  if (Array.isArray(utteranceIds)) {
    for (const id of utteranceIds) if (typeof id === 'string' && id !== '') refs.push({ type: 'utterance', id });
  }
  return refs;
}

/** Schema and source checks also apply to injected compressors, not only the HTTP client. */
export function mergeMemoryEvents(output: unknown, input: CompactInput, stored: ForegroundMemoryEvent[]): { events: ForegroundMemoryEvent[]; summary: string; changedIds: string[] } {
  const parsed = foregroundMemoryChangesSchema.safeParse(output);
  if (!parsed.success) throw new Error('compression_invalid_events');
  if (JSON.stringify(parsed.data).length > input.maxSummaryChars) throw new Error('compression_invalid_summary');
  if (parsed.data.events.length && !parsed.data.summary) throw new Error('compression_invalid_summary');
  const previous = new Map(stored.map((event) => [event.id, event]));
  const visibleIds = new Set(input.history.flatMap((summary) => summary.eventIds));
  const merged = new Map(previous);
  const touched = new Set<string>();
  const allowedSources = input.records.map((record) => ({
    recordId: record.id, start: record.offset, end: record.offset + record.text.length,
  }));
  const mediaByRecord = new Map(input.records.map((record) => [record.id, mediaOfRecord(record.meta)]));
  for (const change of parsed.data.events) {
    const old = change.id === null ? undefined : previous.get(change.id);
    if (change.id !== null && (!old || !visibleIds.has(change.id) || touched.has(change.id))) throw new Error('compression_invalid_events');
    // 统一存储里 legacy 记为 episode + legacySource：只有旧版摘要事件可以沿用 legacy
    if (change.kind === 'legacy' && !old?.legacySource) throw new Error('compression_invalid_events');
    if (change.legacySource || change.sources.length === 0) throw new Error('compression_invalid_sources');
    for (const source of change.sources) {
      if (!allowedSources.some((allowed) => source.recordId === allowed.recordId && source.start >= allowed.start && source.end <= allowed.end)) {
        throw new Error('compression_invalid_sources');
      }
    }
    const id = change.id ?? `fme_${randomUUID()}`;
    touched.add(id);
    const sources = [...new Map([...(old?.sources ?? []), ...change.sources].map((source) => [JSON.stringify(source), source])).values()];
    // 素材引用只由 CPM-o Desktop 按来源行推导（忽略模型输出里的 media），更新时保留旧引用；同一行的素材按行粒度关联。
    const media = [...new Map([...(old?.media ?? []), ...change.sources.flatMap((source) => mediaByRecord.get(source.recordId) ?? [])]
      .map((ref) => [`${ref.type}:${ref.id}`, ref])).values()].slice(0, 64);
    const { media: _ignored, ...fields } = change;
    const event = foregroundMemoryEventSchema.safeParse({
      ...fields, id, sources, legacySource: old?.legacySource ?? false, ...(media.length > 0 ? { media } : {}),
    });
    if (!event.success) throw new Error('compression_invalid_events');
    merged.set(id, event.data);
  }
  const events = [...merged.values()];
  return { events, summary: parsed.data.summary, changedIds: [...touched] };
}

const kinds = { episode: '事件', fact: '事实', preference: '偏好', decision: '决定', task: '任务', legacy: '旧版摘要' };
const statuses = { open: '未完成', completed: '已完成', superseded: '已更正/取代', unknown: '未确认' };

/** Only presentation / init renders prose. Structured event rows remain authoritative. */
export function renderMemoryEvents(events: ForegroundMemoryEvent[]): string {
  return events.map((event) => [
    `【${kinds[event.kind]}｜${event.title}】（${statuses[event.status]}）`,
    ...(event.time ? [`事件时间：${event.time}`] : []),
    ...(event.participants.length ? [`参与者：${event.participants.join('、')}`] : []),
    event.summary,
    ...(event.legacySource ? ['来源包含旧版摘要，部分内容无法追溯原文。'] : []),
    ...(event.media?.length ? [`关联素材：${event.media.map((ref) => `${ref.type === 'photo' ? '照片' : '录音'} ${ref.id}`).join('、')}`] : []),
  ].join('\n')).join('\n\n');
}
