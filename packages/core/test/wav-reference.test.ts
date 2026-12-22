import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { wavReference } from '../src/plugins/o5-adapter/wav-reference';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('uploads the complete WAV and rejects stereo, incorrect rates and truncated chunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cpm-wav-')); dirs.push(dir);
  const path = join(dir, 'reference.wav');
  const wav = Buffer.alloc(48);
  wav.write('RIFF', 0); wav.writeUInt32LE(40, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(4, 40);
  writeFileSync(path, wav);
  expect(wavReference(path)).toEqual({ source: 'base64', format: 'wav', data: wav.toString('base64') });
  wav.writeUInt16LE(2, 22); writeFileSync(path, wav);
  expect(() => wavReference(path)).toThrow('单声道');
  wav.writeUInt16LE(1, 22); wav.writeUInt32LE(24000, 24); writeFileSync(path, wav);
  expect(() => wavReference(path)).toThrow('16kHz');
  wav.writeUInt32LE(16000, 24); writeFileSync(path, wav.subarray(0, 46));
  expect(() => wavReference(path)).toThrow('不完整');
});
