/**
 * PCM16 <-> float32 LE 互转单测（往返一致性 + clamp/NaN 边界）。
 */
import { describe, expect, it } from 'vitest';
import {
  float32Base64ToPcm16,
  float32LEToPcm16,
  pcm16ToFloat32,
  pcm16ToFloat32Base64,
} from '../src/plugins/o5-adapter/pcm';

function pcm16Of(...samples: number[]): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  samples.forEach((sample, index) => view.setInt16(index * 2, sample, true));
  return out;
}

function samplesOf(pcm16: Uint8Array): number[] {
  const view = new DataView(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const out: number[] = [];
  for (let i = 0; i < pcm16.length; i += 2) out.push(view.getInt16(i, true));
  return out;
}

function float32Of(...values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4);
  const view = new DataView(out.buffer);
  values.forEach((value, index) => view.setFloat32(index * 4, value, true));
  return out;
}

describe('pcm conversion', () => {
  it('roundtrips pcm16 -> float32 base64 -> pcm16 exactly', () => {
    const original = pcm16Of(0, 1, -1, 1000, -1000, 32767, -32768, 12345, -12345);
    const encoded = pcm16ToFloat32Base64(original);
    const back = float32Base64ToPcm16(encoded);
    expect(samplesOf(back)).toEqual(samplesOf(original));
  });

  it('roundtrips a full 1-second unit of pseudo-random samples', () => {
    const samples = Array.from({ length: 16_000 }, (_, i) => ((i * 2654435761) % 65536) - 32768);
    const original = pcm16Of(...samples);
    const back = float32Base64ToPcm16(pcm16ToFloat32Base64(original));
    expect(Buffer.from(back).equals(Buffer.from(original))).toBe(true);
  });

  it('clamps out-of-range float32 and zeroes NaN/Inf', () => {
    const raw = float32Of(2, -2, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1, -1);
    const pcm16 = float32LEToPcm16(raw);
    expect(samplesOf(pcm16)).toEqual([32767, -32768, 0, 0, 0, 32767, -32768]);
  });

  it('rejects odd PCM16 length and non-multiple-of-4 float32 length', () => {
    expect(() => pcm16ToFloat32(new Uint8Array(3))).toThrow('invalid PCM16 byte length');
    expect(() => float32LEToPcm16(new Uint8Array(6))).toThrow('invalid float32 PCM byte length');
  });
});
