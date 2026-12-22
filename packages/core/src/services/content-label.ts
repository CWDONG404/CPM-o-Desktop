import fs from 'node:fs';
import { contentLabellingEnabled, contentProvenance, type ContentProvenance } from '@cpmo/protocol';

/** Add a UTF-8 JSON provenance chunk to a WAV, preserving every existing chunk.
 * No option exists to strip a label; existing labels are retained verbatim. */
export function labelWav(bytes: Buffer, provenance: ContentProvenance): Buffer {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Cannot label a non-RIFF/WAVE recording');
  }
  const end = bytes.readUInt32LE(4) + 8;
  if (end !== bytes.length) throw new Error('Invalid WAV container length');
  let labelled = false;
  for (let offset = 12; offset < end;) {
    if (offset + 8 > end) throw new Error('Truncated WAV chunk');
    const size = bytes.readUInt32LE(offset + 4);
    const next = offset + 8 + size + (size % 2);
    if (next > end) throw new Error('Truncated WAV payload');
    if (bytes.toString('ascii', offset, offset + 4) === 'aigl') {
      const existing: unknown = JSON.parse(bytes.toString('utf8', offset + 8, offset + 8 + size));
      // An unrelated/invalid label must not silently suppress provenance injection.
      if (existing !== null && typeof existing === 'object' &&
        Object.entries(provenance).every(([key, value]) => (existing as Record<string, unknown>)[key] === value)) labelled = true;
    }
    offset = next;
  }
  if (labelled) return bytes;
  const payload = Buffer.from(JSON.stringify(provenance), 'utf8');
  const chunk = Buffer.alloc(8 + payload.length + payload.length % 2);
  chunk.write('aigl', 0, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  const result = Buffer.concat([bytes, chunk]);
  result.writeUInt32LE(result.length - 8, 4);
  return result;
}

/**
 * Read-time labelling covers old recordings without rewriting the user's files.
 *
 * `labelled` = 本发行要不要写来源标识，缺省取发行口径（@cpmo/protocol release-profile.ts）；
 * 显式传值只为测试能同时覆盖两种发行版，不是用户开关（产品面没有关闭标识的设置）。
 * 关掉时**原样返回文件字节**——这里管的是写不写标识，不是走不走 `data` 字节通路，
 * 调用方的 fail-closed（读不到文件就 throw / 503）在任何发行版下都不变。
 */
export function readLabelledRecording(
  file: string,
  role: string,
  contentId: string,
  sessionId: string,
  labelled: boolean = contentLabellingEnabled(),
): Buffer {
  const bytes = fs.readFileSync(file);
  if (!labelled || role !== 'assistant') return bytes;
  return labelWav(bytes, contentProvenance(contentId, 'ai_generated', sessionId));
}
