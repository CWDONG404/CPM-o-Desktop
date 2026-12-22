/**
 * token 粗估（全站同一口径：中文≈1 字 1 token，其余≈4 字符 1 token）。
 * 页面展示一律标注 ~，不装精确；接入模型真实 tokenizer 后可替换实现，调用方不动。
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3400-\u9fff\uf900-\ufaff]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}
