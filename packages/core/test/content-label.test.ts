import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { contentLabellingEnabled, contentProvenance } from '@cpmo/protocol';
import { labelWav, readLabelledRecording } from '../src/services/content-label';
import { pcm16WavBytes } from '../src/plugins/recording/wav';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function chunks(wav: Buffer): Array<{ type: string; data: Buffer }> {
  const result = [];
  for (let offset = 12; offset < wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    result.push({ type: wav.toString('ascii', offset, offset + 4), data: wav.subarray(offset + 8, offset + 8 + size) });
    offset += 8 + size + size % 2;
  }
  return result;
}

describe('AI WAV provenance', () => {
  it('preserves playable PCM and every original chunk, with valid RIFF lengths/padding', () => {
    const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
    const original = pcm16WavBytes(pcm, 24000);
    const provenance = contentProvenance('voice-1', 'ai_generated', 'session-1');
    const labelled = labelWav(original, provenance);
    expect(labelled.readUInt32LE(4)).toBe(labelled.length - 8);
    expect(labelled.length % 2).toBe(0);
    const entries = chunks(labelled);
    expect(entries.map((entry) => entry.type)).toEqual(['fmt ', 'data', 'aigl']);
    expect(entries[1]!.data).toEqual(pcm);
    expect(JSON.parse(entries[2]!.data.toString())).toEqual(provenance);
    expect(labelWav(labelled, provenance)).toEqual(labelled);
    expect(original.toString('ascii')).not.toContain('aigl');
  });

  it('labels legacy AI files at download time, leaves raw user audio and the stored file unchanged', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-label-')); roots.push(root);
    const file = path.join(root, 'old.wav');
    const original = pcm16WavBytes(new Uint8Array(320), 16000);
    fs.writeFileSync(file, original);
    expect(readLabelledRecording(file, 'user', 'u1', 's1', true)).toEqual(original);
    const ai = readLabelledRecording(file, 'assistant', 'a1', 's1', true);
    expect(JSON.parse(chunks(ai)[2]!.data.toString())).toMatchObject({ contentId: 'a1', sessionId: 's1', source: 'ai_generated', label: 'AI 生成' });
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('不写标识的发行版：AI 文件原样回字节（不补 aigl），落盘文件同样不动', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-label-off-')); roots.push(root);
    const file = path.join(root, 'old.wav');
    const original = pcm16WavBytes(new Uint8Array(320), 16000);
    fs.writeFileSync(file, original);
    // 关的是「写不写标识」，不是「走不走字节通路」：字节照样读出来，逐字节等于原文件
    expect(readLabelledRecording(file, 'assistant', 'a1', 's1', false)).toEqual(original);
    expect(readLabelledRecording(file, 'user', 'u1', 's1', false)).toEqual(original);
    expect(fs.readFileSync(file)).toEqual(original);
  });

  it('缺省跟随发行口径（不是用户开关：调用方不传就按本棵树的发行版走）', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmo-label-default-')); roots.push(root);
    const file = path.join(root, 'old.wav');
    const original = pcm16WavBytes(new Uint8Array(320), 16000);
    fs.writeFileSync(file, original);
    const bytes = readLabelledRecording(file, 'assistant', 'a1', 's1');
    expect(bytes).toEqual(readLabelledRecording(file, 'assistant', 'a1', 's1', contentLabellingEnabled()));
    expect(chunks(bytes).some((entry) => entry.type === 'aigl')).toBe(contentLabellingEnabled());
  });

  it('rejects invalid input and does not let an unrelated provenance suppress a new label', () => {
    expect(() => labelWav(Buffer.from('not wav'), contentProvenance('a1'))).toThrow();
    const old = pcm16WavBytes(new Uint8Array(20), 24000, contentProvenance('other'));
    const next = labelWav(old, contentProvenance('a1'));
    expect(chunks(next).filter((entry) => entry.type === 'aigl')).toHaveLength(2);
    const broken = Buffer.from(old); broken.writeUInt32LE(9999, 4);
    expect(() => labelWav(broken, contentProvenance('a1'))).toThrow();
  });
});
