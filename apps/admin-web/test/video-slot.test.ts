/**
 * 黑帧维持判定单测（MiniCPM-o 5.5 视频槽会话级语义：video 模式每 unit 必须带帧——
 * 本地视频源关闭时 store 按此判定持续代发 1×1 黑帧）。
 */
import { describe, expect, it } from 'vitest';
import { shouldHoldVideoSlot } from '../src/store/videoSlot';

describe('shouldHoldVideoSlot', () => {
  it('video 模式会话 + 本地视频已关 → 维持（发黑帧）', () => {
    expect(shouldHoldVideoSlot('connected', 'video', false)).toBe(true);
  });

  it('本地视频在采集 → 不代发（真实帧在走）', () => {
    expect(shouldHoldVideoSlot('connected', 'video', true)).toBe(false);
  });

  it('audio 模式会话 → 不维持（视频槽本就不存在）', () => {
    expect(shouldHoldVideoSlot('connected', 'audio', false)).toBe(false);
  });

  it('mediaMode 未知（会话未建立）→ 不维持', () => {
    expect(shouldHoldVideoSlot('connected', undefined, false)).toBe(false);
  });

  it('未连接/连接中 → 不维持', () => {
    expect(shouldHoldVideoSlot('idle', 'video', false)).toBe(false);
    expect(shouldHoldVideoSlot('connecting', 'video', false)).toBe(false);
  });
});
