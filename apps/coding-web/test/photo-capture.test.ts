/**
 * 拍照（MiniCPM-o 5.5 的 take_photo）：coding-web 照搬的抓拍上限与协议一致（照片超了服务端会拒）。
 */
import { describe, expect, it } from 'vitest';
import { INTERACTION_PHOTO_MAX_BYTES } from '@cpmo/protocol';
import { PHOTO_UPLOAD_MAX_BYTES, photoTrackProblem } from '../src/utils/photoCapture';

describe('photoCapture', () => {
  it('抓拍字节上限 = 协议上限', () => {
    expect(PHOTO_UPLOAD_MAX_BYTES).toBe(INTERACTION_PHOTO_MAX_BYTES);
  });
  it('摄像头这一路能不能拍：没开 / 结束了不能拍，暂停中（会话切换）不能拍', () => {
    expect(photoTrackProblem(undefined)).toBe('not_ready');
    const track = (readyState: 'live' | 'ended', enabled: boolean) =>
      ({ readyState, enabled, getSettings: () => ({}), getConstraints: () => ({}) }) as unknown as Parameters<typeof photoTrackProblem>[0];
    expect(photoTrackProblem(track('ended', true))).toBe('not_ready');
    expect(photoTrackProblem(track('live', false))).toBe('paused');
    expect(photoTrackProblem(track('live', true))).toBeUndefined();
  });
});
