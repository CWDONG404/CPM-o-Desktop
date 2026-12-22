/**
 * PCM16 mono WAV 读写 util（自实现，无依赖）：
 * 44 字节标准 RIFF 头 + s16le 数据；user 16kHz / assistant 24kHz 由调用方给定。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ContentProvenance } from '@cpmo/protocol';
import { labelWav } from '../../services/content-label';

const WAV_HEADER_BYTES = 44;
const BYTES_PER_SAMPLE = 2;

/** PCM16 s16le mono → 完整 WAV 字节（44 字节头 + data）。 */
export function pcm16WavBytes(pcm: Uint8Array, sampleRate: number, provenance?: ContentProvenance): Buffer {
  const channels = 1;
  const blockAlign = channels * BYTES_PER_SAMPLE;
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + pcm.length, 4); // ChunkSize
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  header.writeUInt16LE(1, 20); // AudioFormat = PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34); // BitsPerSample
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(pcm.length, 40); // Subchunk2Size
  const bytes = Buffer.concat([header, Buffer.from(pcm)]);
  return provenance === undefined ? bytes : labelWav(bytes, provenance);
}

/**
 * 落盘（目录自动创建）。先写同目录临时文件再改名（同一文件系统内原子替换）：助手段接上 TTS 音频尾巴时会重写已落库的 WAV，
 * 正在被 GET /recordings/:id.wav 读的文件不会读到写了一半的内容。
 */
export function writePcm16Wav(filePath: string, pcm: Uint8Array, sampleRate: number, provenance?: ContentProvenance): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try {
    fs.writeFileSync(temp, pcm16WavBytes(pcm, sampleRate, provenance));
    fs.renameSync(temp, filePath);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}
