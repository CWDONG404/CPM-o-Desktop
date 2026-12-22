/**
 * 唤醒词 → sherpa-onnx KWS keywords 行生成（ppinyin 建模，免训练自定义词）。
 *
 * 思路参考更早那版桌宠的拼音实践（重写非照抄）：
 * - KWS wenetspeech-3.3M 的 tokens.txt 是「声母 + 带调韵母」拼音单元，
 *   任意中文词转成 token 序列即可作为关键词，无需重训；
 * - 词条格式：`x iǎo zh ù sh ǒu @小助手`——@后为命中回报的原文标签；
 * - 叠词/呼唤变体（「小助手小助手」「小助手在吗」）token 数更多、beam 内
 *   累积 boost 证据更足，实测比单个双字词好命中，故一并生成；
 * - tokens.txt 中不存在的 token 会让 KWS 初始化失败——调用方（worker）
 *   捕获后降级，绝不崩主进程。
 */
import { pinyin } from 'pinyin-pro';

/**
 * 单个唤醒词 → 一行 KWS keywords（"声母 带调韵母 … @原词"）。
 * 零声母字（如「爱」）只输出带调韵母。无法转拼音（纯符号等）抛错，调用方过滤。
 */
export function kwsKeywordLine(word: string): string {
  const text = word.trim();
  const initials = pinyin(text, { pattern: 'initial', type: 'array', nonZh: 'removed' });
  const finals = pinyin(text, { pattern: 'final', toneType: 'symbol', type: 'array', nonZh: 'removed' });
  const tokens: string[] = [];
  for (let i = 0; i < finals.length; i += 1) {
    const initial = (initials[i] ?? '').trim();
    const final = (finals[i] ?? '').trim();
    if (initial !== '') tokens.push(initial);
    if (final !== '') tokens.push(final);
  }
  if (tokens.length === 0) throw new Error(`唤醒词「${word}」无法转成拼音 token`);
  return `${tokens.join(' ')} @${text}`;
}

/**
 * 关键词列表 → keywords 文件全部行。
 * 每个词生成：本体 + 「X在吗」+ 短词（≤3 字）叠词变体；命中标签统一回报原词
 * （变体行的 @label 也用原词，规则匹配无需关心用户实际喊的是哪个变体）。
 * 无法转拼音的词整词跳过（返回值里没有它的行），由调用方 trace 告警。
 */
export function kwsKeywordLines(words: string[]): { lines: string[]; skipped: string[] } {
  const lines: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const word of words) {
    const text = word.trim();
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    const variants = [text, `${text}在吗`];
    if (text.length <= 3) variants.push(text + text);
    try {
      for (const variant of new Set(variants)) {
        // 变体行标签固定为原词：命中「小助手小助手」也回报「小助手」
        const line = kwsKeywordLine(variant).replace(/@.*$/, `@${text}`);
        lines.push(line);
      }
    } catch {
      skipped.push(text);
    }
  }
  return { lines, skipped };
}
