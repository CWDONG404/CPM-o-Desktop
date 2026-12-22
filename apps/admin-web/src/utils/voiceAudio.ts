/**
 * 音色音频的纯函数（只做字节拼装，不解码、不修剪、不校验——转换 / 修剪 / 时长与有声校验全在服务端，单测 test/voice-audio.test.ts）：
 * - pcm16ToWav：会话同款采集管线吐出的 16 kHz PCM16 块 → 标准 44 字节头的单声道 PCM16 WAV（逐样本照拷，不过浮点）；
 * - bytesToBase64：上传前转 base64（分块 fromCharCode，避免长参数栈溢出）。
 */
import { VOICE_SAMPLE_RATE } from './voiceLibrary';

export const WAV_HEADER_BYTES = 44;
const BASE64_CHUNK = 0x8000;

/** 样本总数。 */
export function pcm16Length(chunks: readonly Int16Array[]): number {
  return chunks.reduce((sum, chunk) => sum + chunk.length, 0);
}

/** PCM16 块（一块或多块）→ 标准 44 字节头的单声道 PCM16 WAV 字节。 */
export function pcm16ToWav(chunks: Int16Array | readonly Int16Array[], sampleRate: number = VOICE_SAMPLE_RATE): Uint8Array {
  const parts = chunks instanceof Int16Array ? [chunks] : chunks;
  const dataBytes = pcm16Length(parts) * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);
  const ascii = (offset: number, text: string): void => {
    for (let index = 0; index < text.length; index += 1) out[offset + index] = text.charCodeAt(index);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); // fmt 块长
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // 字节率
  view.setUint16(32, 2, true); // 块对齐
  view.setUint16(34, 16, true); // 位深
  ascii(36, 'data');
  view.setUint32(40, dataBytes, true);
  let offset = WAV_HEADER_BYTES;
  for (const part of parts) {
    for (let index = 0; index < part.length; index += 1) {
      view.setInt16(offset, part[index]!, true);
      offset += 2;
    }
  }
  return out;
}

/** 字节 → base64。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index += BASE64_CHUNK) binary += String.fromCharCode(...bytes.subarray(index, index + BASE64_CHUNK));
  return btoa(binary);
}
