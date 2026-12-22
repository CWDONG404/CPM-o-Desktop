/**
 * coding 前台的画面（摄像头 / 屏幕共享给 MiniCPM-o 5.5 看）：预览角标说清画面此刻有没有到 MiniCPM-o 5.5（components/coding/visionView）。
 */
import { describe, expect, it } from 'vitest';
import { visionBadge } from '../src/components/coding/visionView';

describe('visionBadge', () => {
  it('通话前 / 连接中：接通后发给 MiniCPM-o 5.5', () => {
    expect(visionBadge({ status: 'idle', mediaMode: undefined, switching: false })).toBe('beforeCall');
    expect(visionBadge({ status: 'connecting', mediaMode: undefined, switching: false })).toBe('beforeCall');
  });
  it('视频连接：MiniCPM-o 5.5 看得到；正在换连接：正在接通；纯语音连接：画面没送出', () => {
    expect(visionBadge({ status: 'connected', mediaMode: 'video', switching: false })).toBe('sending');
    expect(visionBadge({ status: 'connected', mediaMode: 'audio', switching: true })).toBe('switching');
    expect(visionBadge({ status: 'connected', mediaMode: 'audio', switching: false })).toBe('notSent');
  });
});
