/**
 * 帧尺寸锁（utils/videoCompositor containRect）：MiniCPM-o 5.5 服务端要求同一会话帧尺寸不变，之后的画面等比缩进第一帧的尺寸、补黑边。
 */
import { describe, expect, it } from 'vitest';
import { containRect, fitFrameSize } from '../src/utils/videoCompositor';

describe('containRect', () => {
  it('拍照换档：4:3 锁定后来了 16:9 → 宽撑满、上下补黑边', () => {
    const lock = fitFrameSize({ width: 640, height: 480 });
    expect(lock).toEqual({ width: 640, height: 480 });
    const now = fitFrameSize({ width: 1920, height: 1080 });
    expect(containRect(now, lock)).toEqual({ x: 0, y: 60, width: 640, height: 360 });
  });
  it('16:9 锁定后来了 4:3 → 高撑满、左右补黑边；同尺寸 = 铺满', () => {
    expect(containRect({ width: 640, height: 480 }, { width: 1280, height: 720 })).toEqual({ x: 160, y: 0, width: 960, height: 720 });
    expect(containRect({ width: 1280, height: 720 }, { width: 1280, height: 720 })).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
  });
});
