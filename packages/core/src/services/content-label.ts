import { contentLabellingEnabled, contentProvenance, type ContentProvenance } from '@cpmo/protocol';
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
  if (!labelled || role !== 'assistant') return bytes;
  return labelWav(bytes, contentProvenance(contentId, 'ai_generated', sessionId));
