/**
 * 必须带帧；中途开摄像头帧会被后端忽略）。
 *
 * - shouldHoldVideoSlot：video 模式会话中途关摄像头 → 需要持续发黑帧占住视频槽；
 */
import type { InteractionStatus } from './interactionSession';

/** 黑帧节奏：与正常视频轨一致的 1fps。 */
export const BLACK_FRAME_INTERVAL_MS = 1_000;

/**
 * 是否需要黑帧维持视频槽：会话已连接 + 会话级 video 模式 + 本地视频源已关。
 * mediaMode 未知（会话未建立时不带）不维持。
 */
export function shouldHoldVideoSlot(
  status: InteractionStatus,
  mediaMode: 'audio' | 'video' | undefined,
  videoLive: boolean,
): boolean {
  return status === 'connected' && mediaMode === 'video' && !videoLive;
}


  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    }
  } catch {
  }
}
