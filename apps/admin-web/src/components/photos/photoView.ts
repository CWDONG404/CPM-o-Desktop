/**
 * 照片展示的纯函数（对话流内联 / 成果页共用，可单测）：缩略图尺寸、分辨率串。
 */
import type { PhotoInfo } from '@cpmo/protocol';

/** 对话流内联缩略图的外框：宽不超过 280、高不超过 320（竖拍的照片不至于占满一屏）。 */
export const PHOTO_INLINE_BOX = { width: 280, height: 320 } as const;

/**
 * 按原图宽高比缩进外框（只缩不放）：渲染前就定好占位尺寸，图片加载完成不跳版。
 * 尺寸异常（0 / 非有限）时退回外框宽度的 4:3。
 */
export function photoThumbSize(photo: Pick<PhotoInfo, 'width' | 'height'>, box: { width: number; height: number } = PHOTO_INLINE_BOX): { width: number; height: number } {
  const { width, height } = photo;
  if (!(width > 0) || !(height > 0) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return { width: box.width, height: Math.round((box.width * 3) / 4) };
  }
  const scale = Math.min(1, box.width / width, box.height / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** 分辨率串：1920×1080（数据格式，不进文案包）。 */
export function formatResolution(photo: Pick<PhotoInfo, 'width' | 'height'>): string {
  return `${photo.width}×${photo.height}`;
}
