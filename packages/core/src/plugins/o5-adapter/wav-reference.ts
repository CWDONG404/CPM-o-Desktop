import { readFileSync } from 'node:fs';
import type { SessionInitEvent } from '@cpmo/protocol';

/** v4 paths are local client files, never server paths. Fail before connecting on invalid audio. */
export function wavReference(path: string): NonNullable<SessionInitEvent['tts_prompt_audio']> {
  const bytes = readFileSync(path);
  if (bytes.length > 32 * 1024 * 1024 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('v4 参考音频必须为不超过 32MB 的 WAV 文件');
  }
  let valid = false;
  for (let i = 12; i + 8 <= bytes.length;) {
    const size = bytes.readUInt32LE(i + 4);
    if (i + 8 + size > bytes.length) throw new Error('WAV 数据不完整');
    if (bytes.toString('ascii', i, i + 4) === 'fmt ' && size >= 16) {
      valid = bytes.readUInt16LE(i + 10) === 1 && bytes.readUInt32LE(i + 12) === 16000;
    }
    i += 8 + size + (size % 2);
  }
  if (!valid) throw new Error('v4 参考音频必须为 16kHz 单声道');
  return { source: 'base64', format: 'wav', data: bytes.toString('base64') };
}
