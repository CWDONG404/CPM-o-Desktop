import type Database from 'better-sqlite3';
import { memoryEventSchema, type MemoryEvent } from '@cpmo/protocol';
import { reportedContextTokens } from '../o5-adapter/context-estimator';

/** Only model-reported context occupancy; n_tokens is per-unit output, not context size. */
export function contextTokens(metrics: Record<string, unknown> | undefined): number | undefined {
  return reportedContextTokens(metrics);
}

export interface SessionMemoryOptions {
  contextTokenLimit: number;
  memoryRatio: number;
  maxChars: number;
}

export interface SessionMemory {
  text: string;
  tokenBudget: number;
  estimatedTokens: number;
  tokenCounting: 'utf8-bytes';
  selectedEvents: number;
  omittedEvents: number;
}

function renderInitEvent(event: MemoryEvent): string {
  const statuses = { open: '未完成', completed: '已完成', superseded: '已更正/取代', unknown: '未确认' };
  return [`标题：${event.title}`, `状态：${statuses[event.status]}`, `时间：${event.time ?? '未明确'}`, `摘要：${event.summary}`].join('\n');
}

/** One DB snapshot; inject only a recent prefix of complete rendered events. */
export function buildSessionMemory(db: Database.Database, sessionId: string, namespace: string, options: SessionMemoryOptions): SessionMemory {
  const tokenBudget = Math.floor(options.contextTokenLimit * options.memoryRatio);
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget <= 0) throw new Error('切换记忆预算必须大于 0；请检查 sessionContextTokenLimit 和 sessionMemoryRatio');
  return db.transaction((): SessionMemory => {
    const snapshot = db.prepare('SELECT 1 FROM foreground_memory WHERE session_id = ? AND namespace = ?').get(sessionId, namespace);
    let size = 0;
    // No foreground tokenizer is available. Count UTF-8 bytes conservatively, including headings and separators.
    let estimatedTokens = 0;

    const selected: string[] = [];
    let totalEvents = 0;
    if (snapshot) {
      // 本会话压缩出的事件（v36 起存于统一的 memory_events，session_id 标出处）
      totalEvents = (db.prepare('SELECT COUNT(*) AS count FROM memory_events WHERE session_id = ? AND namespace = ?')
        .get(sessionId, namespace) as { count: number }).count;
      // Recency is storage update time, not the possibly unknown time mentioned in the conversation.
      const events = db.prepare(`SELECT event_json FROM memory_events
        WHERE session_id = ? AND namespace = ? ORDER BY updated_at DESC, position DESC, event_id`).iterate(sessionId, namespace);
      for (const row of events) {
        const event = memoryEventSchema.parse(JSON.parse((row as { event_json: string }).event_json));
        const rendered = renderInitEvent(event);
        const addition = selected.length ? `\n\n${rendered}` : rendered;
        const tokens = Buffer.byteLength(addition, 'utf8');
        if (size + addition.length > options.maxChars || estimatedTokens + tokens > tokenBudget) break;
        selected.push(rendered);
        size += addition.length;
        estimatedTokens += tokens;
      }
    }
    return { text: selected.join('\n\n'), tokenBudget, estimatedTokens, tokenCounting: 'utf8-bytes',
      selectedEvents: selected.length, omittedEvents: totalEvents - selected.length };
  })();
}
