/**
 * 会话回放网关（GET /api/v1/sessions/:id/transcript 与 /task-events 的数据面）。
 *
 * 直接读落库数据（session_transcript / brain_task_events）——不经插件内存，进程重启、对话结束后照常可查；
 * 插件缺席（精简上下文）也不影响读取。两个接口都按行 id 升序翻页，next=本页最后一行 id（无新行回 after）。
 */
import { Context } from 'cordis';
import {
  SESSION_REPLAY_DEFAULT_LIMIT,
  SESSION_REPLAY_MAX_LIMIT,
  type SessionReplayGateway,
  type SessionTaskEventPage,
  type SessionTranscriptPage,
} from '@cpmo/protocol';
import { TaskEventStore } from '../plugins/brain/task-events';
import { listSessionTranscript } from '../plugins/session-transcript';

function boundedLimit(limit: number | undefined): number {
  return limit !== undefined && Number.isInteger(limit) && limit > 0
    ? Math.min(limit, SESSION_REPLAY_MAX_LIMIT)
    : SESSION_REPLAY_DEFAULT_LIMIT;
}

function cursor(after: number | undefined): number {
  return after !== undefined && Number.isInteger(after) && after > 0 ? after : 0;
}

export function createSessionReplayGateway(ctx: Context): SessionReplayGateway {
  const events = new TaskEventStore(() => ctx.sqlite?.db);
  return {
    transcript: (sessionId, after, limit): SessionTranscriptPage => {
      const from = cursor(after);
      let items: SessionTranscriptPage['items'] = [];
      try {
        items = listSessionTranscript(ctx.sqlite.db, sessionId, from, boundedLimit(limit));
      } catch {
        items = []; // 表缺失 / 库已关闭：空页（回放是只读旁路）
      }
      return { sessionId, items, next: items.length > 0 ? items[items.length - 1]!.id : from };
    },
    taskEvents: (sessionId, after, limit): SessionTaskEventPage => {
      const from = cursor(after);
      const items = events.listBySession(sessionId, from, boundedLimit(limit));
      return { sessionId, items, next: items.length > 0 ? items[items.length - 1]!.id : from };
    },
  };
}
