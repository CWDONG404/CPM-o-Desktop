/**
 * 长文本折叠纯函数单测：shouldCollapse（字数/行数阈值）与 stripMarkdownForPreview
 * （折叠态预览去掉 Markdown 记号，避免半截表格/标题破相）；looksLikeMarkdown 哨兵。
 */
import { describe, expect, it } from 'vitest';
import { shouldCollapse, stripMarkdownForPreview } from '../src/components/CollapsibleText';
import { looksLikeMarkdown } from '../src/components/MarkdownText';

describe('shouldCollapse', () => {
  it('短文本（字数与行数都未超）不折叠', () => {
    expect(shouldCollapse('你好')).toBe(false);
  });

  it('超过字数阈值折叠', () => {
    expect(shouldCollapse('a'.repeat(281))).toBe(true);
    expect(shouldCollapse('a'.repeat(279))).toBe(false);
  });

  it('超过行数阈值折叠（字数未超也折）', () => {
    expect(shouldCollapse(Array.from({ length: 7 }, (_, index) => `row${index}`).join('\n'))).toBe(true);
  });

  it('字数未超且行数未超不折叠', () => {
    expect(shouldCollapse('a'.repeat(10) + '\n' + 'b'.repeat(10))).toBe(false);
  });

  it('自定义阈值生效', () => {
    expect(shouldCollapse('abcdef', 3, 20)).toBe(true);
    expect(shouldCollapse('abcdef', 100, 20)).toBe(false);
  });
});

describe('stripMarkdownForPreview', () => {
  it('去掉标题井号', () => {
    expect(stripMarkdownForPreview('## 表格标题')).toBe('表格标题');
  });

  it('去掉表格分隔行与竖线', () => {
    expect(stripMarkdownForPreview('| 型号 | 售价 |\n|------|------|\n| A | 999 |')).toBe('型号 · 售价\nA · 999');
  });

  it('去掉粗体星号', () => {
    expect(stripMarkdownForPreview('**iPhone 17**')).toBe('iPhone 17');
  });

  it('去引用尖括号', () => {
    expect(stripMarkdownForPreview('> 提示：这是引用')).toBe('提示：这是引用');
  });

  it('去围栏代码块标记', () => {
    expect(stripMarkdownForPreview('```js\nconst a = 1;\n```')).toBe('const a = 1;');
  });

  it('列表点转圆点', () => {
    expect(stripMarkdownForPreview('- 第一项\n- 第二项')).toBe('• 第一项\n• 第二项');
  });

  it('连续空行压缩', () => {
    expect(stripMarkdownForPreview('甲\n\n\n\n乙')).toBe('甲\n\n乙');
  });

  it('空串安全', () => {
    expect(stripMarkdownForPreview('')).toBe('');
  });
});

describe('looksLikeMarkdown', () => {
  it('纯句子不算 Markdown', () => {
    expect(looksLikeMarkdown('你好，今天天气不错')).toBe(false);
    expect(looksLikeMarkdown('我推荐你买那个，拍照好续航强')).toBe(false);
  });

  it('标题 / 表格 / 粗体 / 围栏算 Markdown', () => {
    expect(looksLikeMarkdown('## 标题')).toBe(true);
    expect(looksLikeMarkdown('| 型号 | 售价 |')).toBe(true);
    expect(looksLikeMarkdown('**加粗**')).toBe(true);
    expect(looksLikeMarkdown('```ts\ncode\n```')).toBe(true);
  });
});
