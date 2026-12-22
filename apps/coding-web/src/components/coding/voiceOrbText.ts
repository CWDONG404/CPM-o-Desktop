/**
 * coding 前台状态行（语音球下面那行）的文案：
 * - connecting 有细分时用状态条 / 会话标签同一套词表——排队写「排队中（第 N 位，共 M 人，预计约 X）」，
 *   模型准备中写「模型准备中…」，上下文处理中写对应那句（网关没给的项不写）；
 * - 其余状态用 voice.states 的短词（点一下开始说话 / 在听 / 你再说…）。
 * 纯函数：词表由调用方按当前界面语言传入（页面订阅 useMessages 时随语言切换重算），页面与单测共用。
 */
import type { Messages } from '../../i18n/messages';
import type { ConnectingDetail } from '../../pet/status';
import { voiceLinkConnectingText } from '../../store/voiceLink';
import type { VoiceOrbState } from './VoiceOrb';

export function voiceStateText(state: VoiceOrbState, connecting: ConnectingDetail | undefined, m: Messages): string {
  if (connecting !== undefined) return voiceLinkConnectingText(connecting, m.shell.voiceLink);
  return m.coding.voice.states[state];
}
