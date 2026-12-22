/** Coding 前台的小工具：状态色、相对时间、会话所在位置（工作区 + 分支）。 */
import type { CodingSession, CodingSessionStatus } from '@cpmo/protocol';
import type { Messages } from '../../i18n/messages';
import { ACCENT, STATUS_CRITICAL_FILL, STATUS_OK_FILL, STATUS_WARNING_FILL, TEXT_TERTIARY } from '../../theme/tokens';
import type { TranscriptEntry } from '../../store/interactionSession';

export const CODING_STATUS_COLOR: Record<CodingSessionStatus, string> = {
  needs_you: STATUS_WARNING_FILL,
  working: ACCENT,
  idle: STATUS_OK_FILL,
  failed: STATUS_CRITICAL_FILL,
  closed: TEXT_TERTIARY,
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 相对时间（Intl.RelativeTimeFormat，按界面语言；一分钟内「刚刚」）。 */
export function relativeTime(ts: number, locale: string, justNow: string, now = Date.now()): string {
  const diff = ts - now;
  const abs = Math.abs(diff);
  if (abs < MINUTE) return justNow;
  let format: Intl.RelativeTimeFormat;
  try {
    format = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  } catch {
    format = new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' });
  }
  if (abs < HOUR) return format.format(Math.round(diff / MINUTE), 'minute');
  if (abs < DAY) return format.format(Math.round(diff / HOUR), 'hour');
  return format.format(Math.round(diff / DAY), 'day');
}

/** 会话所在位置：工作区名（worktree 时带分支）；临时目录时写「临时目录」。 */
export function sessionWhere(session: Pick<CodingSession, 'workspaceName' | 'branch' | 'isolation'>, words: Messages['coding']['sidebar']): string {
  const name = session.workspaceName ?? words.scratch;
  return session.isolation === 'worktree' && session.branch !== undefined && session.branch !== '' ? `${name} · ${session.branch}` : name;
}

/** 行上的一句话：在等你的事 > 最新进度 > 上一轮摘要 / 错误。 */
export function sessionLine(session: CodingSession): string | undefined {
  if (session.status === 'needs_you' && session.waiting !== undefined) return session.waiting.text;
  if (session.status === 'working' && session.progress !== undefined && session.progress !== '') return session.progress;
  if (session.status === 'failed' && session.lastError !== undefined) return session.lastError;
  return session.lastSummary ?? session.progress;
}

/** 录音段（GET /sessions/:id/utterances）→ 转写气泡：去掉没出字的段，同角色相邻段合成一条。 */
export function utterancesToTranscript(items: ReadonlyArray<{ role: string; text: string; startedAt: number }>): TranscriptEntry[] {
  const out: TranscriptEntry[] = [];
  for (const item of [...items].sort((a, b) => a.startedAt - b.startedAt)) {
    const text = item.text.trim();
    if (text === '') continue;
    const role = item.role === 'user' ? 'user' : 'assistant';
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.text = `${last.text}${role === 'assistant' ? '' : ' '}${text}`;
    else out.push({ id: out.length + 1, role, text, ts: item.startedAt, closed: true });
  }
  return out;
}
