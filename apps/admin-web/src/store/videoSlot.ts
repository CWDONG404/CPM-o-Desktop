/**
 * 视频槽维持（MiniCPM-o 5.5 协议约束：视频槽是会话级的——init 定 mode，video 模式下每 unit
 * 必须带帧；中途开摄像头帧会被后端忽略）。
 *
 * - shouldHoldVideoSlot：video 模式会话中途关摄像头 → 需要持续发黑帧占住视频槽；
 * - 黑帧选择：canvas 现生成的纯黑 JPEG（而非"缓存最后一帧变暗"——更简单、零隐私残留），
 *   尺寸 = 本通电话锁定的帧尺寸（服务端要求帧尺寸不变；没锁时 1280×720），按尺寸缓存；
 *   无 canvas 环境返回 undefined（调用方跳过本拍，不炸）。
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

/** 还没有锁定帧尺寸时黑帧用的尺寸（之后的真画面会等比缩进它；16:9，长边同抓帧上限）。 */
export const DEFAULT_BLACK_FRAME_SIZE = { width: 1280, height: 720 } as const;

/** 黑帧缓存（按尺寸；null = 生成失败，不再试）。 */
const blackFrames = new Map<string, string | null>();

/**
 * 纯黑 JPEG base64（不含 data: 前缀）；canvas 不可用时 undefined。
 * 尺寸 = 本通电话锁定的帧尺寸（MiniCPM-o 5.5 服务端要求同一会话帧尺寸不变，见 utils/videoCompositor「尺寸锁」）。
 */
export function getBlackFrameJpeg(size: { width: number; height: number } = DEFAULT_BLACK_FRAME_SIZE): string | undefined {
  const key = `${size.width}x${size.height}`;
  const cached = blackFrames.get(key);
  if (cached !== undefined) return cached ?? undefined;
  let jpeg: string | null = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext('2d');
    if (ctx !== null) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, size.width, size.height);
      const dataUrl = canvas.toDataURL('image/jpeg');
      const comma = dataUrl.indexOf(',');
      jpeg = comma >= 0 ? dataUrl.slice(comma + 1) : null;
    }
  } catch {
    jpeg = null;
  }
  blackFrames.set(key, jpeg);
  return jpeg ?? undefined;
}
