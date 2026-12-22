/**
 * unit 五轨纯函数层单测：rmsDb 三档 / VU→dBFS 换算 / 委派状态迁移→工具事件 /
 * wire media.summary 桶解析与回灌五轨挂载。
 */
import { describe, expect, it } from 'vitest';
import type { DelegationUpdateMessage, UnitTickMessage, WireEventRecord } from '@cpmo/protocol';
import {
  AUDIO_TIER_SOFT_DB,
  AUDIO_TIER_VOICED_DB,
  attachTrackData,
  audioTierOf,
  deriveToolEvent,
  micLevelToRmsDb,
  parseMediaBuckets,
} from '../src/store/unitTracks';

const update = (
  delegationId: string,
  status: DelegationUpdateMessage['status'],
  ts: number,
  summary = '查天气',
): DelegationUpdateMessage => ({ type: 'delegation.update', delegationId, status, summary, ts });

const unit = (unitIndex: number, ts: number, lane: UnitTickMessage['lane'] = 'listen'): UnitTickMessage => ({
  type: 'unit.tick',
  unitIndex,
  lane,
  ts,
});

let ordinal = 0;
const mediaEvent = (payload: Record<string, unknown>, direction: 'up' | 'down' = 'up'): WireEventRecord => {
  ordinal += 1;
  return {
    sessionId: 'interaction-1-1',
    generation: 1,
    ordinal,
    direction,
    eventType: 'media.summary',
    eventJson: JSON.stringify(payload),
    sizeBytes: 0,
    createdAt: 0,
  };
};

describe('audioTierOf / micLevelToRmsDb', () => {
  it('三档边界：≥-35 有声、[-55,-35) 弱声、<-55 静音；undefined 透传', () => {
    expect(audioTierOf(AUDIO_TIER_VOICED_DB)).toBe('voiced');
    expect(audioTierOf(-20)).toBe('voiced');
    expect(audioTierOf(AUDIO_TIER_VOICED_DB - 0.1)).toBe('soft');
    expect(audioTierOf(AUDIO_TIER_SOFT_DB)).toBe('soft');
    expect(audioTierOf(AUDIO_TIER_SOFT_DB - 0.1)).toBe('silent');
    expect(audioTierOf(-120)).toBe('silent');
    expect(audioTierOf(undefined)).toBeUndefined();
  });

  it('VU 电平换算：0→-120 下限；0.1→-20；1→0（与 wire rmsDbOf 同口径保留 1 位）', () => {
    expect(micLevelToRmsDb(0)).toBe(-120);
    expect(micLevelToRmsDb(0.1)).toBe(-20);
    expect(micLevelToRmsDb(1)).toBe(0);
    expect(micLevelToRmsDb(1e-9)).toBe(-120); // 不穿透下限
  });
});

describe('deriveToolEvent', () => {
  it('首见 queued → tool_started 握手；同任务重复推送不再出标记', () => {
    const first = deriveToolEvent(undefined, update('d1', 'queued', 1_000));
    expect(first).toMatchObject({ kind: 'tool_started', delegationId: 'd1', label: '查天气' });
    expect(deriveToolEvent('queued', update('d1', 'running', 2_000))).toBeUndefined();
  });

  it('首入终态 → tool_result 回填；终态后重复推送幂等', () => {
    expect(deriveToolEvent('running', update('d1', 'done', 3_000))).toMatchObject({ kind: 'tool_result' });
    expect(deriveToolEvent('done', update('d1', 'done', 4_000))).toBeUndefined();
    // failed/cancelled 同为回填落点（活动流走 status 变体，脉冲同色义）
    expect(deriveToolEvent('running', update('d2', 'cancelled', 5_000))).toMatchObject({ kind: 'tool_result' });
  });

  it('首见即终态（回灌只留末态的极端情况）→ 直接出 tool_result', () => {
    expect(deriveToolEvent(undefined, update('d3', 'done', 1_000))).toMatchObject({ kind: 'tool_result' });
  });
});

describe('parseMediaBuckets / attachTrackData', () => {
  it('media.summary 桶解析：脏 JSON 与非桶行跳过，字段回落', () => {
    const buckets = parseMediaBuckets([
      mediaEvent({ __mediaSummary: true, source: 'audio.chunk', count: 8, firstTs: 1_000, lastTs: 1_900, bucketMs: 1_000, rmsDb: -30 }),
      mediaEvent({ __mediaSummary: true, source: 'video.frame', count: 1, firstTs: 1_200 }),
      mediaEvent({ notABucket: true }),
      { ...mediaEvent({}), eventJson: '{broken' },
    ]);
    expect(buckets).toHaveLength(2);
    expect(buckets[0]).toMatchObject({ source: 'audio.chunk', rmsDb: -30, direction: 'up' });
    expect(buckets[1]).toMatchObject({ source: 'video.frame', lastTs: 1_200, bucketMs: 1_000 });
  });

  it('回灌五轨挂载：秒桶按 ts 对齐到 unit；上行视频桶 → videoSource=unknown；下行桶不掺和', () => {
    const units = [unit(1, 1_100), unit(2, 2_100)];
    const buckets = parseMediaBuckets([
      mediaEvent({ __mediaSummary: true, source: 'audio.chunk', count: 8, firstTs: 1_000, lastTs: 1_900, bucketMs: 1_000, rmsDb: -28 }),
      mediaEvent({ __mediaSummary: true, source: 'video.frame', count: 1, firstTs: 2_050, bucketMs: 1_000 }),
      mediaEvent({ __mediaSummary: true, source: 'audio.out', count: 4, firstTs: 2_000, bucketMs: 1_000, rmsDb: -10 }, 'down'),
    ]);
    const enriched = attachTrackData(units, buckets, []);
    expect(enriched[0]).toMatchObject({ unitIndex: 1, rmsDb: -28 });
    expect(enriched[0]?.videoSource).toBeUndefined();
    expect(enriched[1]?.videoSource).toBe('unknown');
    expect(enriched[1]?.rmsDb).toBeUndefined(); // audio.out 是下行 TTS，不进 user_audio 轨
  });

  it('委派事件挂到事件后的第一拍；没有后拍挂最后一拍（落点不丢）', () => {
    const units = [unit(1, 1_000), unit(2, 2_000)];
    const enriched = attachTrackData(units, [], [
      update('d1', 'queued', 1_500), // → unit 2
      update('d1', 'done', 9_000), // 超出末拍 → 挂最后一拍
    ]);
    expect(enriched[0]?.toolEvents).toBeUndefined();
    expect(enriched[1]?.toolEvents?.map((event) => event.kind)).toEqual(['tool_started', 'tool_result']);
  });
});
