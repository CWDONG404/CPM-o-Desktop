/**
 * 前台实时声纹门 ForegroundSpeakerGate 单测（纯逻辑、不碰 worker）：
 * - 积够一窗（earlyScoreBytes 有声字节）才发一次待打分请求，之前一律 forward（旁路放行）；
 * - 硬拒绝 → 本话段后续 suppress；非硬拒绝 → 继续 forward；
 * - 静音超过 gapMs = 话段结束：回放行、代号 +1、下一话段重新判定；
 * - 判定在途不重复发；一窗判回后再积一窗发下一次（话段中途换人也能抓）；
 * - 跨话段 / 被取代的迟到判定按 gen 作废。
 */
import { describe, expect, it } from 'vitest';
import { ForegroundSpeakerGate } from '../src/plugins/speaker-lock/foreground-gate';

/** 16kHz PCM16：每片 3200 字节 = 0.1s。 */
const CHUNK_BYTES = 3_200;
const WINDOW_BYTES = 6_400; // earlyScoreBytes = 0.2s
const chunk = (bytes = CHUNK_BYTES): Buffer => Buffer.alloc(bytes, 1);

function gate(): ForegroundSpeakerGate {
  return new ForegroundSpeakerGate({ earlyScoreBytes: WINDOW_BYTES, gapMs: 500 });
}

describe('speaker-lock / ForegroundSpeakerGate', () => {
  it('不够一窗一律 forward、不发判定（旁路放行）', () => {
    const g = gate();
    const r1 = g.observe(chunk(), true, CHUNK_BYTES);
    expect(r1.action).toBe('forward');
    expect(r1.decision).toBeUndefined();
  });

  it('积够一窗发一次判定（gen=0，窗≈earlyScoreBytes）；判定未回期间仍 forward', () => {
    const g = gate();
    expect(g.observe(chunk(), true, CHUNK_BYTES).decision).toBeUndefined();
    const second = g.observe(chunk(), true, CHUNK_BYTES);
    expect(second.decision).toBeDefined();
    expect(second.decision?.gen).toBe(0);
    expect(second.decision?.pcm.length).toBe(WINDOW_BYTES);
    expect(second.decision?.durationSec).toBeCloseTo(0.2, 5);
    expect(second.action).toBe('forward'); // 判定还没回来
    expect(g.busy).toBe(true);
  });

  it('硬拒绝 → 本话段后续 suppress；判定在途不重复发，判回后再积一窗发第二次', () => {
    const g = gate();
    g.observe(chunk(), true, CHUNK_BYTES);
    const dec = g.observe(chunk(), true, CHUNK_BYTES).decision!;
    // 在途：再喂一片不再发新判定
    const during = g.observe(chunk(), true, CHUNK_BYTES);
    expect(during.decision).toBeUndefined();
    expect(during.action).toBe('forward');
    // 判为非主人
    g.resolve(dec.gen, true);
    expect(g.action).toBe('suppress');
    // 再积够一窗 → 第二次判定（同 gen，deciding 已清）
    const again = g.observe(chunk(), true, CHUNK_BYTES);
    expect(again.decision).toBeDefined();
    expect(again.action).toBe('suppress'); // 仍压制，直到判回
  });

  it('非硬拒绝 → 继续 forward', () => {
    const g = gate();
    g.observe(chunk(), true, CHUNK_BYTES);
    const dec = g.observe(chunk(), true, CHUNK_BYTES).decision!;
    g.resolve(dec.gen, false);
    expect(g.action).toBe('forward');
  });

  it('静音超过 gapMs = 话段结束：回放行、代号 +1、清在途', () => {
    const g = gate();
    g.observe(chunk(), true, CHUNK_BYTES);
    const dec = g.observe(chunk(), true, CHUNK_BYTES).decision!;
    g.resolve(dec.gen, true);
    expect(g.action).toBe('suppress');
    // 5 片 0.1s 静音 = 500ms → 收段
    for (let i = 0; i < 5; i++) g.observe(chunk(), false, CHUNK_BYTES);
    expect(g.action).toBe('forward');
    // 新话段：重新积一窗，gen 已 +1
    g.observe(chunk(), true, CHUNK_BYTES);
    const next = g.observe(chunk(), true, CHUNK_BYTES).decision!;
    expect(next.gen).toBe(1);
  });

  it('跨话段的迟到判定按 gen 作废（不把旧话段的拒绝扣到新话段）', () => {
    const g = gate();
    g.observe(chunk(), true, CHUNK_BYTES);
    const stale = g.observe(chunk(), true, CHUNK_BYTES).decision!; // gen=0
    // 收段（gen→1）
    for (let i = 0; i < 5; i++) g.observe(chunk(), false, CHUNK_BYTES);
    // 旧判定现在才回来：作废，不改状态
    g.resolve(stale.gen, true);
    expect(g.action).toBe('forward');
  });

  it('只静音（本话段从没出过声）不触发收段逻辑，一直 forward', () => {
    const g = gate();
    for (let i = 0; i < 20; i++) expect(g.observe(chunk(), false, CHUNK_BYTES).action).toBe('forward');
  });
});
