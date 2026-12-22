/** 画面预览（VideoPreview）的纯逻辑：角标说清画面此刻有没有到 MiniCPM-o 5.5。 */
import type { InteractionStatus } from '../../store/interactionSession';

export type VisionBadge = 'beforeCall' | 'switching' | 'sending' | 'notSent';

/**
 * 通话前 / 连接中 → 接通后发给 MiniCPM-o 5.5；正在换带画面的连接 → 正在接通；视频连接 → MiniCPM-o 5.5 看得到；
 * 纯语音连接（语音模型不支持视频、或换连接失败）→ 画面没送出。
 */
export function visionBadge(input: { status: InteractionStatus; mediaMode: 'audio' | 'video' | undefined; switching: boolean }): VisionBadge {
  if (input.status !== 'connected') return 'beforeCall';
  if (input.switching) return 'switching';
  return input.mediaMode === 'video' ? 'sending' : 'notSent';
}
