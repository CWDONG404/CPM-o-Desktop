/**
 * 模型名守卫（2026-12-22 用户要求）：用户可见文案里不得再把语音模型称作裸「o5」/「O5」，
 * 统一写成 MiniCPM-o 5.5（或 o5.5）。代码标识符（o5-adapter / o5PromptZh / ctx.o5）与路由取值
 * （o5 路线 / enum(asr / o5) / o5 = … / `o5`：）不在此列，按形状放行。
 * 覆盖：各语言消息库（字符串与带参函数的产出）+ 配置覆盖层（label / help / description）。
 */
import { describe, expect, it } from 'vitest';
import { getMessages } from '../src/i18n/messages';
import { getEaWords } from '../src/components/ea/eaWords';
import { LOCALES } from '../src/i18n/locale';
import { getConfigOverlay } from '../src/i18n/config';

/** 独立 token：两侧不是标识符字符。O5 一律拦；o5 放行路由取值（后面跟 = / ＝ / 路线，或前后带反引号 / 前面是 asr /）。 */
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
      // 需要结构化入参的格式化函数：跳过（静态部分已由其它用例覆盖）
    }
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) collect(value, `${path}.${key}`, out);
  }
}

describe('模型名统一为 MiniCPM-o 5.5（界面文案不把模型叫 o5）', () => {
  it('判据有效：旧写法命中，标识符 / 路由值放行', () => {
    expect(MODEL_O5.test('语音模型（O5）')).toBe(true);
    expect(MODEL_O5.test('o5 网关模型池')).toBe(true);
    expect(MODEL_O5.test('O5 控制（Freefall 模式）')).toBe(true);
    expect(MODEL_O5.test('o5-adapter')).toBe(false);
    expect(MODEL_O5.test('cua.o5PromptZh')).toBe(false);
    expect(MODEL_O5.test('ctx.o5')).toBe(false);
    expect(MODEL_O5.test('o5 路线（MiniCPM-o 5.5 控制）')).toBe(false);
    expect(MODEL_O5.test('o5 = MiniCPM-o 5.5 control')).toBe(false);
    expect(MODEL_O5.test('o5＝MiniCPM-o 5.5 控制')).toBe(false);
    expect(MODEL_O5.test('enum(asr / o5)')).toBe(false);
    expect(MODEL_O5.test('- `o5`：MiniCPM-o 5.5 控制')).toBe(false);
    expect(MODEL_O5.test('MiniCPM-o 5.5')).toBe(false);
  });

  for (const locale of LOCALES) {
    it(`${locale}：消息库`, () => {
      const texts: Array<[string, string]> = [];
      collect(getMessages(locale), locale, texts);
      expect(texts.length).toBeGreaterThan(100);
      const hits = texts.filter(([, text]) => MODEL_O5.test(text)).map(([path, text]) => `${path}: ${text.slice(0, 100)}`);
      expect(hits).toEqual([]);
    });
    it(`${locale}：账户中心文案（getEaWords，不进通用 Messages）`, () => {
      const texts: Array<[string, string]> = [];
      collect(getEaWords(locale), `${locale}.ea`, texts);
      expect(texts.length).toBeGreaterThan(30);
      const hits = texts.filter(([, text]) => MODEL_O5.test(text)).map(([path, text]) => `${path}: ${text.slice(0, 100)}`);
      expect(hits).toEqual([]);
    });
    it(`${locale}：配置覆盖层`, () => {
      const overlay = getConfigOverlay(locale);
      if (overlay === undefined) return; // zh-CN 用服务端原文（core 侧有同款用例）
      const texts: Array<[string, string]> = [];
      collect(overlay, locale, texts);
      const hits = texts.filter(([, text]) => MODEL_O5.test(text)).map(([path, text]) => `${path}: ${text.slice(0, 100)}`);
      expect(hits).toEqual([]);
    });
  }
});
