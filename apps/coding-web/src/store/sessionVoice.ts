/**
 * 本场会话音色核对（session.state.voice.check）的提示口径（纯函数；持有窗口的 toast 与对话页的 Alert 共用，单测 test/session-voice-notice.test.ts）：
 * - replaced：模型服务回报的参考音频和发出去的对不上（服务端换掉了，例如网关没放行自定义音色）；
 * - unreported：模型服务没回报用的是哪个音色（选了音色才报）；
 * - ok / 缺省：不提示。
 * toast 只在持有窗口弹、同一场会话同一种结果只弹一次（takeSessionVoiceAlert 记在调用方给的 Set 里）；
 * 对话页的 Alert 跟随窗口也能看到（读 store 的最近一帧 session.state），可关闭（按会话 + 结果记住）。
 */
import type { SessionVoiceState, VoiceInfo } from '@cpmo/protocol';
import type { Messages } from '../i18n/messages';
import { sessionVoiceName } from '../utils/voiceLibrary';

export type SessionVoiceAlert = 'replaced' | 'unreported';

/** 需要提示的核对结果（ok / 还没回报 → undefined）。 */
export function sessionVoiceAlertOf(voice: Pick<SessionVoiceState, 'check'> | undefined): SessionVoiceAlert | undefined {
  const check = voice?.check;
  return check === 'replaced' || check === 'unreported' ? check : undefined;
}

/** 会话的身份键（core 会话号 → 开始时刻 → 'live'）。 */
export function sessionVoiceKey(frame: { sessionId?: string; startedAt?: number }): string {
  return frame.sessionId ?? (frame.startedAt !== undefined ? String(frame.startedAt) : 'live');
}

/** 某场会话某种结果的提示键（toast 去重 / Alert 关闭记忆共用）。 */
export function sessionVoiceAlertKey(frame: { sessionId?: string; startedAt?: number }, alert: SessionVoiceAlert): string {
  return `${sessionVoiceKey(frame)}:${alert}`;
}

/** 这一帧要不要弹 toast：需要提示、且这场会话这种结果还没弹过（弹过的记进 seen）。 */
export function takeSessionVoiceAlert(seen: Set<string>, frame: { sessionId?: string; startedAt?: number; voice?: SessionVoiceState }): SessionVoiceAlert | undefined {
  const alert = sessionVoiceAlertOf(frame.voice);
  if (alert === undefined) return undefined;
  const key = sessionVoiceAlertKey(frame, alert);
  if (seen.has(key)) return undefined;
  seen.add(key);
  return alert;
}

/** 提示文案（不需要提示 → undefined）。音色名（含 actual）一律走 utils/voiceLibrary.sessionVoiceName，与设置 / 开始页一致。 */
export function sessionVoiceNoticeText(voice: SessionVoiceState | undefined, voices: readonly VoiceInfo[] | undefined, words: Messages['voices']): string | undefined {
  const alert = sessionVoiceAlertOf(voice);
  if (alert === undefined || voice === undefined) return undefined;
  const name = sessionVoiceName(voice, voices, words.names);
  if (alert === 'unreported') return words.session.unreported(name);
  // 实际用的音色同一套取名：预置音色按 id 在列表里找到 preset.key 本地化，找不到用服务端名字
  const actual = voice.actual !== undefined ? sessionVoiceName({ id: voice.actual.id, name: voice.actual.name }, voices, words.names) : undefined;
  return words.session.replaced(name, actual);
}
