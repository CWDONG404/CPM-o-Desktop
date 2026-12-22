/**
 * 时间线：把一段时间内发生的事从库里拼成按时间排序的行（压缩输入 / 最近原文共用）。
 *
 * 来源（列名以 services/sqlite.ts 为准）：
 * - session_transcript：用户语音转写（role=user, source=asr）/ 用户键入（source=typed）/ 模型回复（role=assistant）；
 *   思考轨与系统提示不进（思考不是对话事实，提示是界面事）。读前先 flush 让未收束的段落落库（不关门）。
 *   识别结果总比说话晚到：窗口读按 ts，之后的读按「行 id 之后」接着拿，迟到的用户原话不会丢在两次读之间；
 * - tool_call_log：前台工具调用（排除 close_kind=background 的后台自用调用）：调用行 + 结果摘要行；
 *   delegate_task 的结论由 brain_tasks 行承担，不重复；
 * - brain_tasks：本会话、在窗内收尾（done/failed/cancelled）的顶层任务结论；进行中的任务不在时间线里
 *   （切换时从 host.snapshot().runningDelegations 写进「后台任务」段）。
 * - 卡片事件：当前没有落库表，不进时间线。
 */
import type Database from 'better-sqlite3';
import {
  TIMELINE_ARGS_MAX_CHARS,
  TIMELINE_RESULT_MAX_CHARS,
  TIMELINE_ROW_LIMIT,
  TIMELINE_TASK_MAX_CHARS,
} from './constants';
import type { Timeline, TimelineKind, TimelineLine } from './strategies/types';
import { clip, formatRelative } from './text-estimate';

export interface TimelineDeps {
  db: Database.Database;
  /** 读前把该会话未收束的转写段落落库（不关门）；缺席时直接读库。 */
  flush?: (sessionId: string) => void;
}

export interface TimelineRange {
  sessionId: string;
  /** 闭区间 [fromTs, toTs]（ms）。 */
  fromTs: number;
  toTs: number;
  /** 给了它：转写行改按「id > 该值」读（不再按 fromTs 过滤，迟到的识别结果也收）。 */
  afterTranscriptId?: number;
}

interface TranscriptRow {
  id: number;
  ts: number;
  role: string;
  source: string;
  text: string;
}

interface ToolLogRow {
  id: number;
  tool_call_id: string;
  name: string;
  args_raw: string;
  result: string | null;
  status: string;
  duration_ms: number | null;
  created_at: number;
}

interface TaskRow {
  id: string;
  request: string;
  status: string;
  result: string | null;
  error: string | null;
  updated_at: number;
}

const DELEGATE_TOOL_NAME = 'delegate_task';
const TASK_REQUEST_PREVIEW_CHARS = 40;

/** 时间线行的中文标签（§4.1）。 */
export const TIMELINE_LABELS: Record<TimelineKind, string> = {
  user_speech: '用户语音转写',
  user_typed: '用户键入',
  assistant: '模型回复',
  tool_call: '工具调用',
  tool_result: '工具结果',
  task: '后台任务',
  card: '卡片',
};

function transcriptKind(role: string, source: string): TimelineKind | undefined {
  if (role === 'user') return source === 'typed' ? 'user_typed' : 'user_speech';
  if (role === 'assistant') return 'assistant';
  return undefined;
}

function readTranscript(db: Database.Database, range: TimelineRange): { lines: TimelineLine[]; lastId: number; userLines: number } {
  const rows =
    range.afterTranscriptId !== undefined
      ? (db
          .prepare(
            `SELECT id, ts, role, source, text FROM session_transcript
             WHERE session_id = ? AND id > ? AND ts <= ? ORDER BY id ASC LIMIT ${TIMELINE_ROW_LIMIT}`,
          )
          .all(range.sessionId, range.afterTranscriptId, range.toTs) as TranscriptRow[])
      : (db
          .prepare(
            `SELECT id, ts, role, source, text FROM session_transcript
             WHERE session_id = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC, id ASC LIMIT ${TIMELINE_ROW_LIMIT}`,
          )
          .all(range.sessionId, range.fromTs, range.toTs) as TranscriptRow[]);
  const lines: TimelineLine[] = [];
  let lastId = range.afterTranscriptId ?? 0;
  let userLines = 0;
  for (const row of rows) {
    lastId = Math.max(lastId, row.id);
    const kind = transcriptKind(row.role, row.source);
    if (kind === undefined) continue;
    const text = row.text.trim();
    if (text === '') continue;
    if (kind !== 'assistant') userLines += 1;
    lines.push({ ts: row.ts, kind, text });
  }
  return { lines, lastId, userLines };
}

function readToolCalls(db: Database.Database, range: TimelineRange): TimelineLine[] {
  const rows = db
    .prepare(
      `SELECT id, tool_call_id, name, args_raw, result, status, duration_ms, created_at FROM tool_call_log
       WHERE session_id = ? AND created_at >= ? AND created_at <= ?
         AND (close_kind IS NULL OR close_kind <> 'background')
       ORDER BY created_at ASC, id ASC LIMIT ${TIMELINE_ROW_LIMIT}`,
    )
    .all(range.sessionId, range.fromTs, range.toTs) as ToolLogRow[];
  const lines: TimelineLine[] = [];
  for (const row of rows) {
    const args = clip(row.args_raw, TIMELINE_ARGS_MAX_CHARS);
    lines.push({ ts: row.created_at, kind: 'tool_call', name: row.name, text: args === '' ? `${row.name}()` : `${row.name}(${args})` });
    const result = (row.result ?? '').trim();
    if (row.status === 'pending' || result === '' || row.name === DELEGATE_TOOL_NAME) continue;
    const resultTs = Math.min(range.toTs, row.created_at + Math.max(0, row.duration_ms ?? 0));
    lines.push({ ts: resultTs, kind: 'tool_result', name: row.name, text: `${row.name} → ${clip(result, TIMELINE_RESULT_MAX_CHARS)}` });
  }
  return lines;
}

function taskConclusion(row: TaskRow): string {
  const request = clip(row.request, TASK_REQUEST_PREVIEW_CHARS);
  if (row.status === 'done') return clip(`「${request}」结论：${(row.result ?? '').trim()}`, TIMELINE_TASK_MAX_CHARS);
  if (row.status === 'failed') return clip(`「${request}」失败：${(row.error ?? '').trim()}`, TIMELINE_TASK_MAX_CHARS);
  return clip(`「${request}」已停止`, TIMELINE_TASK_MAX_CHARS);
}

function readTasks(db: Database.Database, range: TimelineRange): TimelineLine[] {
  const rows = db
    .prepare(
      `SELECT id, request, status, result, error, updated_at FROM brain_tasks
       WHERE session_id = ? AND status IN ('done', 'failed', 'cancelled') AND parent_task_id IS NULL
         AND updated_at >= ? AND updated_at <= ?
       ORDER BY updated_at ASC LIMIT ${TIMELINE_ROW_LIMIT}`,
    )
    .all(range.sessionId, range.fromTs, range.toTs) as TaskRow[];
  return rows.map((row) => ({ ts: row.updated_at, kind: 'task' as const, taskId: row.id, text: taskConclusion(row) }));
}

/** 读一段时间线（同刻按 用户 → 模型 → 工具 → 任务 排序）。库缺表时抛错由调用方处理。 */
export function readTimeline(deps: TimelineDeps, range: TimelineRange): Timeline {
  deps.flush?.(range.sessionId);
  const transcript = readTranscript(deps.db, range);
  const lines = [...transcript.lines, ...readToolCalls(deps.db, range), ...readTasks(deps.db, range)];
  const order: Record<TimelineKind, number> = { user_speech: 0, user_typed: 0, assistant: 1, tool_call: 2, tool_result: 2, task: 3, card: 4 };
  lines.sort((a, b) => a.ts - b.ts || order[a.kind] - order[b.kind]);
  return { lines, userLines: transcript.userLines, lastTranscriptId: transcript.lastId };
}

/** 单行标签（后台任务带 #id）。 */
export function timelineLabel(line: TimelineLine): string {
  return line.kind === 'task' && line.taskId !== undefined ? `${TIMELINE_LABELS.task} #${line.taskId}` : TIMELINE_LABELS[line.kind];
}

/** §4.1 文本块：`N. [MM:SS][标签] 正文`，时间相对会话开始。 */
export function renderTimelineText(lines: TimelineLine[], startedAt: number): string {
  return lines
    .map((line, index) => `${index + 1}. [${formatRelative((line.ts - startedAt) / 1_000)}][${timelineLabel(line)}] ${line.text}`)
    .join('\n');
}
