/**
 * 1 秒 unit 分帧器单测（聚合、静音补齐、input_id 序列、video 取尾帧、video 没帧附黑帧占位）。
 */
import { UNIT_PCM16_BYTES } from '@cpmo/protocol';
import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { float32Base64ToPcm16 } from '../src/plugins/o5-adapter/pcm';
import { UnitFramer, VIDEO_SLOT_PLACEHOLDER_JPEG } from '../src/plugins/o5-adapter/unit-framer';

const HALF_UNIT = new Uint8Array(UNIT_PCM16_BYTES / 2).fill(7);

describe('UnitFramer', () => {
  it('aggregates fragments into exactly one-second units', () => {
    const framer = new UnitFramer();
    expect(framer.push({ pcm16: HALF_UNIT })).toHaveLength(0);
    const units = framer.push({ pcm16: HALF_UNIT });
    expect(units).toHaveLength(1);
    const unit = units[0]!;
    expect(unit.type).toBe('input.append');
    expect(unit.input_id).toBe('unit_001');
    expect(unit.input.input_id).toBe('unit_001'); // FC runtime 只读 input 容器
    const pcm16 = float32Base64ToPcm16(unit.input.audio);
    expect(pcm16.length).toBe(UNIT_PCM16_BYTES);
  });

  it('splits an oversized fragment into multiple sequential units', () => {
    const framer = new UnitFramer();
    const twoAndHalf = new Uint8Array(UNIT_PCM16_BYTES * 2.5).fill(3);
    const units = framer.push({ pcm16: twoAndHalf });
    expect(units.map((unit) => unit.input_id)).toEqual(['unit_001', 'unit_002']);
  });

  it('pads the trailing partial unit with silence on force_commit', () => {
    const framer = new UnitFramer();
    framer.push({ pcm16: HALF_UNIT });
    const units = framer.push({ forceCommit: true });
    expect(units).toHaveLength(1);
    const pcm16 = float32Base64ToPcm16(units[0]!.input.audio);
    expect(pcm16.length).toBe(UNIT_PCM16_BYTES);
    // 前半段是原数据，后半段必须是补齐的静音
    expect(pcm16.slice(0, HALF_UNIT.length)).toEqual(HALF_UNIT);
    expect(pcm16.slice(HALF_UNIT.length).every((byte) => byte === 0)).toBe(true);
  });

  it('emits a full-silence unit when force_commit hits an empty buffer', () => {
    const framer = new UnitFramer();
    const units = framer.push({ forceCommit: true });
    expect(units).toHaveLength(1);
    const pcm16 = float32Base64ToPcm16(units[0]!.input.audio);
    expect(pcm16.every((byte) => byte === 0)).toBe(true);
  });

  it('bufferedSamples：切完 unit 后的余量（浏览器据此把抓帧锁在下一个切点前）', () => {
    const framer = new UnitFramer();
    const chunk = new Uint8Array(2_048 * 2); // 浏览器上行块：2048 个样本
    for (let index = 0; index < 7; index += 1) expect(framer.push({ pcm16: chunk })).toHaveLength(0);
    expect(framer.bufferedSamples).toBe(14_336);
    expect(framer.push({ pcm16: chunk })).toHaveLength(1); // 第 8 块凑满 16000
    expect(framer.bufferedSamples).toBe(384);
  });

  it('forceListen 落在凑不满 unit 的块上：记到下一个产出的 unit，只落一次（浏览器 128ms 块）', () => {
    const framer = new UnitFramer();
    const chunk = new Uint8Array(2_048 * 2); // 浏览器上行块：2048 个样本 = 128ms
    // 第 1 个 unit 正常凑满
    for (let index = 0; index < 7; index += 1) expect(framer.push({ pcm16: chunk })).toHaveLength(0);
    const first = framer.push({ pcm16: chunk });
    expect(first).toHaveLength(1);
    expect(first[0]!.input.force_listen).toBeUndefined();
    // 打断：带 forceListen 的这一块凑不满 unit（旧实现在这里把标记吞掉）
    expect(framer.push({ pcm16: chunk, forceListen: true })).toHaveLength(0);
    const units = [];
    for (let index = 0; index < 20; index += 1) units.push(...framer.push({ pcm16: chunk }));
    expect(units.length).toBeGreaterThanOrEqual(2);
    expect(units[0]!.input.force_listen).toBe(true); // 打断后第一个产出的 unit 带上
    expect(units.slice(1).every((unit) => unit.input.force_listen === undefined)).toBe(true); // 只落一次
  });

  it('forceListen 的块本身凑满 unit：照旧打在这次产出的 unit 上（一块多 unit 时都带）', () => {
    const framer = new UnitFramer();
    const one = framer.push({ pcm16: new Uint8Array(UNIT_PCM16_BYTES), forceListen: true });
    expect(one.map((unit) => unit.input.force_listen)).toEqual([true]);
    expect(framer.push({ pcm16: new Uint8Array(UNIT_PCM16_BYTES) })[0]!.input.force_listen).toBeUndefined();
    const two = framer.push({ pcm16: new Uint8Array(UNIT_PCM16_BYTES * 2), forceListen: true });
    expect(two.map((unit) => unit.input.force_listen)).toEqual([true, true]);
  });

  it('forceListen 还没落地就遇到 force_commit：补出来的那个 unit 带上，之后不再带', () => {
    const framer = new UnitFramer();
    framer.push({ pcm16: HALF_UNIT, forceListen: true });
    const flushed = framer.push({ forceCommit: true });
    expect(flushed.map((unit) => unit.input.force_listen)).toEqual([true]);
    expect(framer.push({ pcm16: new Uint8Array(UNIT_PCM16_BYTES) })[0]!.input.force_listen).toBeUndefined();
  });

  it('keeps only the last video frame per unit in video mode', () => {
    const framer = new UnitFramer('video');
    const full = new Uint8Array(UNIT_PCM16_BYTES);
    const units = framer.push({ pcm16: full, videoFrames: ['f1', 'f2', 'f3'] });
    expect(units[0]!.input.video_frames).toEqual(['f3']);
  });

  it('video mode never leaves the video slot empty: no frame yet → black placeholder frame', () => {
    const full = new Uint8Array(UNIT_PCM16_BYTES);
    // 会话开头首帧未到：片段不带帧 / 带空列表，unit 都附黑帧占位
    expect(new UnitFramer('video').push({ pcm16: full })[0]!.input.video_frames).toEqual([VIDEO_SLOT_PLACEHOLDER_JPEG]);
    expect(new UnitFramer('video').push({ pcm16: full, videoFrames: [] })[0]!.input.video_frames).toEqual([
      VIDEO_SLOT_PLACEHOLDER_JPEG,
    ]);
    // force_commit 补出来的静音 unit 同样带帧
    expect(new UnitFramer('video').push({ forceCommit: true })[0]!.input.video_frames).toEqual([VIDEO_SLOT_PLACEHOLDER_JPEG]);
    // audio 模式（样本级不发视频槽）：有帧也不附
    expect(new UnitFramer('audio').push({ pcm16: full })[0]!.input.video_frames).toBeUndefined();
    expect(new UnitFramer('audio').push({ pcm16: full, videoFrames: ['f1'] })[0]!.input.video_frames).toBeUndefined();
  });

  it('the placeholder decodes as a 1×1 pure-black JPEG', async () => {
    const image = sharp(Buffer.from(VIDEO_SLOT_PLACEHOLDER_JPEG, 'base64'));
    expect(await image.metadata()).toMatchObject({ format: 'jpeg', width: 1, height: 1, channels: 3 });
    expect([...(await image.raw().toBuffer())]).toEqual([0, 0, 0]);
  });

  it('rejects input after stop', () => {
    const framer = new UnitFramer();
    framer.stop();
    expect(() => framer.push({ pcm16: HALF_UNIT })).toThrow('MiniCPM-o 5.5 input is closing');
  });
});
