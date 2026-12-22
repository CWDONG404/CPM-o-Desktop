/**
 * 接着上次通话（Desktop / coding 前台，session.start.continueCall）：把选中通话里 O5 侧的记录拼成一段文字，进新连接 init 的任务段。
 *
 * 与记忆无关——原文照搬，按时间顺序：
 * - session_transcript：用户的话（语音转写 / 键入）、O5 说的话（assistant）、O5 的思考（think）、后台推给 O5 的消息
 *   （system：提问 / 授权 / 无管道收尾通知等；meta 带 errorKind 的是界面上的连接错误，O5 没看到过，不进）；
 * - tool_call_log：O5 的工具调用（参数原文）与它收到的结果（后台自用的 close_kind=background 不进）。
 * 超出字数上限时从最早的开始省略（标明省了几条），最后一条都放不下时截它的开头、留结尾。
 * O5 的协议没有「历史轮次」这种结构（init 只有系统段和工具定义），所以只能以文字进上下文，跟会话切换带记忆段同一个位置。
 */
import type Database from 'better-sqlite3';
import type { PromptLanguageBase } from '@cpmo/protocol';

/** 单条（一句话 / 一次参数 / 一次结果）最多多少字：防一条超长结果把整段预算吃光。 */
export const CALL_HISTORY_ITEM_MAX_CHARS = 4_000;

interface TranscriptRow {
  id: number;
  ts: number;
  role: string;
  source: string;
  text: string;
  meta_json: string | null;
}

interface ToolRow {
  id: number;
  name: string;
  args_raw: string;
  result: string | null;
  status: string;
  created_at: number;
  duration_ms: number | null;
}

type LineKind = 'user' | 'typed' | 'assistant' | 'think' | 'notice' | 'tool_call' | 'tool_result';

interface Line {
  ts: number;
  order: number;
  kind: LineKind;
  text: string;
  name?: string;
}

export interface CallHistory {
  text: string;
  /** 拼了几通（有内容的）。 */
  calls: number;
  /** 留下的条数 / 省掉的条数。 */
  lines: number;
  omitted: number;
}

const ORDER: Record<LineKind, number> = { user: 0, typed: 0, notice: 1, think: 2, assistant: 3, tool_call: 4, tool_result: 5 };

function clipItem(text: string): string {
  const trimmed = text.trim();
  return trimmed.length <= CALL_HISTORY_ITEM_MAX_CHARS ? trimmed : `${trimmed.slice(0, CALL_HISTORY_ITEM_MAX_CHARS)}…（后略）`;
}

function isUiError(meta: string | null): boolean {
  if (meta === null) return false;
  try {
    const value = JSON.parse(meta) as { errorKind?: unknown };
    return value !== null && typeof value === 'object' && value.errorKind !== undefined;
  } catch {
    return false;
  }
}

function transcriptKind(row: TranscriptRow): LineKind | undefined {
  if (row.role === 'user') return row.source === 'typed' ? 'typed' : 'user';
  if (row.role === 'assistant') return 'assistant';
  if (row.role === 'think') return 'think';
  if (row.role === 'system') return isUiError(row.meta_json) ? undefined : 'notice';
  return undefined;
}

/** 一通电话的全部原文行（按时间；同刻 用户 → 后台消息 → 思考 → 说的话 → 工具）。 */
export function readCallLines(db: Database.Database, sessionId: string): Line[] {
  const lines: Line[] = [];
  const transcript = db
    .prepare('SELECT id, ts, role, source, text, meta_json FROM session_transcript WHERE session_id = ? ORDER BY id ASC')
    .all(sessionId) as TranscriptRow[];
  for (const row of transcript) {
    const kind = transcriptKind(row);
    if (kind === undefined || row.text.trim() === '') continue;
    lines.push({ ts: row.ts, order: ORDER[kind], kind, text: clipItem(row.text) });
  }
  const tools = db
    .prepare(
      `SELECT id, name, args_raw, result, status, created_at, duration_ms FROM tool_call_log
       WHERE session_id = ? AND (close_kind IS NULL OR close_kind <> 'background') ORDER BY created_at ASC, id ASC`,
    )
    .all(sessionId) as ToolRow[];
  for (const row of tools) {
    lines.push({ ts: row.created_at, order: ORDER.tool_call, kind: 'tool_call', name: row.name, text: clipItem(row.args_raw) });
    const result = (row.result ?? '').trim();
    const at = row.created_at + Math.max(0, row.duration_ms ?? 0);
    if (result !== '') lines.push({ ts: at, order: ORDER.tool_result, kind: 'tool_result', name: row.name, text: clipItem(result) });
    else if (row.status === 'pending') lines.push({ ts: at, order: ORDER.tool_result, kind: 'tool_result', name: row.name, text: '' });
  }
  return lines.sort((a, b) => a.ts - b.ts || a.order - b.order);
}

const WORDS = {
  zh: {
    header:
      '[上次通话原文] 以下是你与用户之前通话的记录。用户问刚才说过什么、请你复述计划或列出细节时，按记录中最后确认的版本直接回答，包括当时工具返回的结果。' +
      '不要为了复述已有内容重新委派或搜索。记录里没有的细节不要猜；若需要补查，把已知内容和缺少的部分一起交给后台。未完成任务的最新进展需要另查，不要重新发起原任务。',
    footer: '[上次通话原文结束]',
    call: (at: string): string => `—— 一通电话（${at} 开始）——`,
    omitted: (count: number): string => `（更早的 ${count} 条省略）`,
    user: '用户',
    typed: '用户（打字）',
    assistant: '你',
    think: '你（思考）',
    notice: '后台消息',
    call_: (name: string, args: string): string => `你调用 ${name}${args === '' ? '()' : `：${args}`}`,
    result: (name: string, text: string): string => (text === '' ? `${name} 没有结果（电话结束时还没回来）` : `${name} 的结果：${text}`),
  },
  en: {
    header:
      '[Earlier call transcript] These are records of your earlier conversation with the user. When asked to recall a plan or list its details, answer directly from the latest agreed version, including recorded tool results. ' +
      'Do not delegate or search just to repeat information already here. Do not guess missing details. If a lookup is needed, pass along the known facts and specify what is missing. Check the current status of unfinished work without starting it again.',
    footer: '[End of earlier call transcript]',
    call: (at: string): string => `—— A call (started ${at}) ——`,
    omitted: (count: number): string => `(${count} earlier lines omitted)`,
    user: 'User',
    typed: 'User (typed)',
    assistant: 'You',
    think: 'You (thinking)',
    notice: 'Backend message',
    call_: (name: string, args: string): string => `You called ${name}${args === '' ? '()' : `: ${args}`}`,
    result: (name: string, text: string): string => (text === '' ? `${name} returned nothing (the call ended before it came back)` : `${name} result: ${text}`),
  },
} as const;

function clock(ts: number, timezone: string | undefined, withDate: boolean): string {
  const format = (zone: string | undefined): string =>
    new Intl.DateTimeFormat('zh-CN', {
      ...(zone !== undefined ? { timeZone: zone } : {}),
      ...(withDate ? { month: '2-digit', day: '2-digit' } : {}),
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(ts));
  try {
    return format(timezone);
  } catch {
    return format(undefined);
  }
}

function renderLine(line: Line, words: (typeof WORDS)['zh' | 'en'], timezone: string | undefined): string {
  const at = `[${clock(line.ts, timezone, false)}]`;
  switch (line.kind) {
    case 'user':
      return `${at} ${words.user}：${line.text}`;
    case 'typed':
      return `${at} ${words.typed}：${line.text}`;
    case 'assistant':
      return `${at} ${words.assistant}：${line.text}`;
    case 'think':
      return `${at} ${words.think}：${line.text}`;
    case 'notice':
      return `${at} ${words.notice}：${line.text}`;
    case 'tool_call':
      return `${at} ${words.call_(line.name ?? '', line.text)}`;
    case 'tool_result':
      return `${at} ${words.result(line.name ?? '', line.text)}`;
  }
}

/**
 * 几通电话（从早到晚）→ 一段原文。没有一条内容时 text 为空串（不拼）。
 * maxChars 含头尾；从最新往回装，装不下的更早条目省略（每通的分隔行跟着它的第一条走）。
 */
export function renderCallHistory(
  db: Database.Database,
  calls: readonly string[],
  options: { maxChars: number; base: PromptLanguageBase; timezone?: string },
): CallHistory {
  const words = options.base === 'en' ? WORDS.en : WORDS.zh;
  const rendered: Array<{ text: string; heading?: string }> = [];
  let callCount = 0;
  for (const sessionId of calls) {
    const lines = readCallLines(db, sessionId);
    if (lines.length === 0) continue;
    callCount += 1;
    const heading = words.call(clock(lines[0]!.ts, options.timezone, true));
    lines.forEach((line, index) => rendered.push({ text: renderLine(line, words, options.timezone), ...(index === 0 ? { heading } : {}) }));
  }
  if (rendered.length === 0) return { text: '', calls: 0, lines: 0, omitted: 0 };
  const fixed = words.header.length + words.footer.length + 2;
  // 省略提示的长度按最坏情况预留（条数位数不会超过总条数的位数）
  const omittedReserve = words.omitted(rendered.length).length + 1;
  let used = fixed;
  const kept: string[] = [];
  let index = rendered.length - 1;
  for (; index >= 0; index -= 1) {
    const item = rendered[index]!;
    const block = item.heading !== undefined ? `${item.heading}\n${item.text}` : item.text;
    const reserve = index > 0 ? omittedReserve : 0;
    if (used + block.length + 1 + reserve <= options.maxChars) {
      kept.unshift(block);
      used += block.length + 1;
      continue;
    }
    if (kept.length === 0) {
      // 最后一条都放不下：截它的开头、留结尾
      const room = options.maxChars - used - 1 - reserve;
      if (room > 1) kept.unshift(`…${item.text.slice(item.text.length - (room - 1))}`);
      index -= 1;
    }
    break;
  }
  const omitted = Math.max(0, index + 1);
  const body = omitted > 0 ? [words.omitted(omitted), ...kept] : kept;
  return { text: [words.header, ...body, words.footer].join('\n'), calls: callCount, lines: rendered.length - omitted, omitted };
}
