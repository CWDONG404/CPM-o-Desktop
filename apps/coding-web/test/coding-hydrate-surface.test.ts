/**
 * coding 前台只回显自己的对话：上一会话只回灌 surface='coding' 的台账会话，别的窗口里进行的会话也只跟随 coding 前台的。
 * 原管理界面 / 桌宠的会话（surface 缺省）与老台账一律不算。
 */
import { describe, expect, it } from 'vitest';
import type { WireSessionSummary } from '@cpmo/protocol';
import { isCodingLive, pickLatestInteractionSession } from '../src/store/hydrate';

const wire = (sessionId: string, surface?: 'coding'): WireSessionSummary => ({
  sessionId,
  generations: 1,
  eventCount: 1,
  upCount: 0,
  downCount: 1,
  totalBytes: 1,
  firstAt: 0,
  lastAt: 0,
  ...(surface !== undefined ? { surface } : {}),
});

describe('coding 前台回灌 / 跟随只认自己的会话', () => {
  it('上一会话：跳过原管理界面的会话与非交互台账，取最近的 coding 会话；没有就不回灌', () => {
    expect(pickLatestInteractionSession([wire('interaction-3-1'), wire('o5-x', 'coding'), wire('interaction-2-1', 'coding'), wire('interaction-1-1', 'coding')])?.sessionId).toBe('interaction-2-1');
    expect(pickLatestInteractionSession([wire('interaction-3-1'), wire('interaction-2-1')])).toBeUndefined();
    expect(pickLatestInteractionSession([])).toBeUndefined();
  });

  it('跟随：只跟 coding 前台正在进行的会话', () => {
    expect(isCodingLive({ active: true, wireSessionId: 'interaction-1-1', surface: 'coding' })).toBe(true);
    expect(isCodingLive({ active: true, wireSessionId: 'interaction-1-1' })).toBe(false);
    expect(isCodingLive({ active: true, surface: 'coding' })).toBe(false);
    expect(isCodingLive({ active: false })).toBe(false);
  });
});
