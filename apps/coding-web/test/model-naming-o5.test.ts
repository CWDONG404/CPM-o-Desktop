/**
 * 模型名守卫（2026-12-22 用户要求）：coding 前台的界面文案不得再把语音模型称作裸「o5」/「O5」，
 * 统一写 MiniCPM-o 5.5。路由取值 / 标识符（o5-adapter / o5 路线 等）不在此列，按形状放行。
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '../src/i18n/messages';

const MODEL_O5 = new RegExp(
  '(?<![A-Za-z0-9_/.\\-])O5(?![A-Za-z0-9_/.\\-])' +
    '|' +
    '(?<!asr / )(?<![A-Za-z0-9_/.\\-])o5(?![A-Za-z0-9_/.\\-`]|\\s*[=＝]|\\s*路线)',
);

function collect(node: unknown, path: string, out: Array<[string, string]>): void {
  if (typeof node === 'string') {
    out.push([path, node]);
  } else if (typeof node === 'function') {
    try {
      const text = (node as (...args: unknown[]) => unknown)('x', 'y', 'z', 'w');
      if (typeof text === 'string') out.push([path, text]);
    } catch {
      // 需要结构化入参的格式化函数：跳过
    }
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) collect(value, `${path}.${key}`, out);
  }
}

describe('模型名统一为 MiniCPM-o 5.5（coding 前台文案不把模型叫 o5）', () => {
  it('判据有效：旧写法命中，标识符 / 路由值放行', () => {
    expect(MODEL_O5.test('O5 keeps only the delegate_task tool')).toBe(true);
    expect(MODEL_O5.test('o5 网关')).toBe(true);
    expect(MODEL_O5.test('o5-adapter')).toBe(false);
    expect(MODEL_O5.test('MiniCPM-o 5.5 keeps only')).toBe(false);
  });

  for (const locale of ['zh-CN', 'en'] as const) {
    it(`${locale}：消息库`, () => {
      const texts: Array<[string, string]> = [];
      collect(getMessages(locale), locale, texts);
      expect(texts.length).toBeGreaterThan(50);
      const hits = texts.filter(([, text]) => MODEL_O5.test(text)).map(([path, text]) => `${path}: ${text.slice(0, 100)}`);
      expect(hits).toEqual([]);
    });
  }
});
