/**
 * 音色音频（前端只做字节拼装与采集，转换 / 修剪 / 校验全在服务端）：
 * - pcm16ToWav 字节级：44 字节标准头（RIFF / fmt 16 / PCM / 单声道 / 16 kHz / 字节率 / 块对齐 / 16 位 / data 长）+ 样本逐个照拷（多块按序拼）；
 * - base64 往返；
 * - startVoiceRecording（注入假的采集函数 = 会话同款 createMicCapture 的形状）：收块（拷一份）、满 maxSec 截断不再收、
 *   stop 放掉麦克风并交回 WAV、cancel 放掉麦克风；电平 / 已录秒数；
 *   选的设备不在 → 按会话同一规则退回系统默认；权限被拒 / 没有设备如实报，不退。
 */
import { describe, expect, it } from 'vitest';
import { WAV_HEADER_BYTES, bytesToBase64, pcm16Length, pcm16ToWav } from '../src/utils/voiceAudio';
import { VoiceMediaError, micErrorOf, startVoiceRecording, type OpenVoiceCapture } from '../src/utils/voiceMedia';

const ascii = (bytes: Uint8Array, start: number, length: number): string => String.fromCharCode(...bytes.subarray(start, start + length));

describe('pcm16ToWav', () => {
  it('写出 44 字节标准头的 16 kHz 单声道 PCM16 WAV，样本照拷', () => {
    const wav = pcm16ToWav(new Int16Array([0, 16_384, -16_384, 32_767, -32_768]));
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(wav.length).toBe(WAV_HEADER_BYTES + 10);
    expect(ascii(wav, 0, 4)).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 10);
    expect(ascii(wav, 8, 8)).toBe('WAVEfmt ');
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(28, true)).toBe(32_000);
    expect(view.getUint16(32, true)).toBe(2);
    expect(view.getUint16(34, true)).toBe(16);
    expect(ascii(wav, 36, 4)).toBe('data');
    expect(view.getUint32(40, true)).toBe(10);
    expect(Array.from({ length: 5 }, (_, index) => view.getInt16(44 + index * 2, true))).toEqual([0, 16_384, -16_384, 32_767, -32_768]);
    // 小端字节
    expect(Array.from(wav.subarray(44, 50))).toEqual([0x00, 0x00, 0x00, 0x40, 0x00, 0xc0]);
  });

  it('多块按序拼接；采样率可指定；空输入只有头', () => {
    const wav = pcm16ToWav([new Int16Array([1, 2]), new Int16Array([]), new Int16Array([3])], 8_000);
    const view = new DataView(wav.buffer);
    expect(view.getUint32(24, true)).toBe(8_000);
    expect(view.getUint32(28, true)).toBe(16_000);
    expect(view.getUint32(40, true)).toBe(6);
    expect([view.getInt16(44, true), view.getInt16(46, true), view.getInt16(48, true)]).toEqual([1, 2, 3]);
    expect(pcm16Length([new Int16Array(3), new Int16Array(4)])).toBe(7);
    const empty = pcm16ToWav([]);
    expect(empty.length).toBe(WAV_HEADER_BYTES);
    expect(new DataView(empty.buffer).getUint32(40, true)).toBe(0);
  });
});

describe('bytesToBase64', () => {
  it('与 Buffer 的 base64 一致（跨分块边界）', () => {
    const bytes = new Uint8Array(70_000).map((_, index) => (index * 31) % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString('base64'));
    expect(bytesToBase64(new Uint8Array(0))).toBe('');
  });
});

/** 假的采集：记下开的设备、交出喂块的口子。 */
function fakeCapture(failures: Record<string, Error> = {}) {
  const opened: Array<string | undefined> = [];
  let feed: ((pcm16: Int16Array) => void) | undefined;
  let closed = 0;
  const open: OpenVoiceCapture = async (onChunk, deviceId) => {
    opened.push(deviceId);
    const failure = failures[deviceId ?? 'default'];
    if (failure !== undefined) throw failure;
    feed = onChunk;
    return { label: deviceId === undefined ? '内建麦克风' : `设备 ${deviceId}`, readLevel: () => 0.4, close: () => void (closed += 1) };
  };
  return { open, opened, feed: (pcm16: Int16Array) => feed?.(pcm16), closed: () => closed };
}

const named = (name: string): Error => Object.assign(new Error(name), { name });

describe('startVoiceRecording', () => {
  it('收块拷一份、按样本计时；stop 放掉麦克风并交回 WAV', async () => {
    const fake = fakeCapture();
    const recording = await startVoiceRecording({ open: fake.open, deviceId: 'usb-1' });
    expect(fake.opened).toEqual(['usb-1']);
    expect(recording.label).toBe('设备 usb-1');
    const chunk = new Int16Array(1600).fill(1000);
    fake.feed(chunk);
    chunk.fill(0); // 采集管线复用缓冲：改了也不影响已收的
    fake.feed(new Int16Array(800).fill(-5));
    expect(recording.elapsedSec()).toBeCloseTo(0.15, 5);
    expect(recording.level()).toBe(0.4);
    expect(recording.full()).toBe(false);
    const recorded = recording.stop();
    expect(fake.closed()).toBe(1);
    expect(recorded.samples).toBe(2400);
    expect(recorded.durationSec).toBeCloseTo(0.15, 5);
    expect(recorded.wav.length).toBe(WAV_HEADER_BYTES + 4800);
    const view = new DataView(recorded.wav.buffer);
    expect(view.getInt16(44, true)).toBe(1000);
    expect(view.getInt16(44 + 1600 * 2, true)).toBe(-5);
    // 停了以后到的块不收、电平归零；重复 stop 不重复关
    fake.feed(new Int16Array(100));
    expect(recording.level()).toBe(0);
    expect(recording.stop().samples).toBe(2400);
    expect(fake.closed()).toBe(1);
  });

  it('满 maxSec 截断，之后的块不再收', async () => {
    const fake = fakeCapture();
    const recording = await startVoiceRecording({ open: fake.open, deviceId: 'x', maxSec: 0.1 });
    fake.feed(new Int16Array(1000));
    fake.feed(new Int16Array(1000));
    expect(recording.full()).toBe(true);
    fake.feed(new Int16Array(1000));
    expect(recording.stop().samples).toBe(1600);
  });

  it('cancel 放掉麦克风并丢弃', async () => {
    const fake = fakeCapture();
    const recording = await startVoiceRecording({ open: fake.open, deviceId: 'x' });
    fake.feed(new Int16Array(500));
    recording.cancel();
    expect(fake.closed()).toBe(1);
    expect(recording.elapsedSec()).toBe(0);
  });

  it('选的设备不在 / 被占用 → 退回系统默认', async () => {
    const fake = fakeCapture({ gone: named('OverconstrainedError') });
    const recording = await startVoiceRecording({ open: fake.open, deviceId: 'gone' });
    expect(fake.opened).toEqual(['gone', undefined]);
    expect(recording.label).toBe('内建麦克风');
  });

  it('权限被拒不退、如实报；系统默认也没有 → 没有麦克风', async () => {
    const denied = fakeCapture({ x: named('NotAllowedError') });
    await expect(startVoiceRecording({ open: denied.open, deviceId: 'x' })).rejects.toMatchObject({ kind: 'mic-denied' });
    expect(denied.opened).toEqual(['x']);
    const none = fakeCapture({ x: named('NotFoundError'), default: named('NotFoundError') });
    await expect(startVoiceRecording({ open: none.open, deviceId: 'x' })).rejects.toMatchObject({ kind: 'mic-missing' });
    expect(none.opened).toEqual(['x', undefined]);
  });

  it('错误分类', () => {
    expect(micErrorOf(named('NotAllowedError')).kind).toBe('mic-denied');
    expect(micErrorOf(named('SecurityError')).kind).toBe('mic-denied');
    expect(micErrorOf(named('NotFoundError')).kind).toBe('mic-missing');
    expect(micErrorOf(named('NotReadableError'))).toMatchObject({ kind: 'mic-failed', message: 'NotReadableError' });
    expect(micErrorOf('boom')).toBeInstanceOf(VoiceMediaError);
  });

  it('当前环境没有采集能力 → unsupported', async () => {
    await expect(startVoiceRecording()).rejects.toMatchObject({ kind: 'unsupported' });
  });
});
