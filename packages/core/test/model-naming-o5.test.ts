/**
 * 模型名守卫（2026-12-22 用户要求）：服务端注册表的中文原文（description / uiHints label & help）直接显示在设置页与安装引导里，
 * 不得再把语音模型称作裸「o5」/「O5」——统一写 MiniCPM-o 5.5。代码标识符与路由取值（o5 路线 / o5＝…）不在此列，按形状放行。
 */
import { describe, expect, it } from 'vitest';
import { o5ConfigSpec } from '../src/plugins/o5-adapter';
import { cuaConfigSpec } from '../src/plugins/cua';
import { interactionConfigSpec } from '../src/plugins/interaction-bridge';

const MODEL_O5 = new RegExp(
  '(?<![A-Za-z0-9_/.\\-])O5(?![A-Za-z0-9_/.\\-])' +
    '|' +
    '(?<!asr / )(?<![A-Za-z0-9_/.\\-])o5(?![A-Za-z0-9_/.\\-`]|\\s*[=＝]|\\s*路线)',
);

function specTexts(spec: { label?: string; description?: string; uiHints?: Record<string, { label?: string; help?: string } | undefined> }): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (spec.label) out.push(['label', spec.label]);
  if (spec.description) out.push(['description', spec.description]);
  for (const [key, hint] of Object.entries(spec.uiHints ?? {})) {
    if (hint?.label) out.push([`${key}.label`, hint.label]);
    if (hint?.help) out.push([`${key}.help`, hint.help]);
  }
  return out;
}

describe('模型名统一为 MiniCPM-o 5.5（配置注册表中文原文不把模型叫 o5）', () => {
  it('判据有效：旧写法命中，标识符 / 路由值放行', () => {
    expect(MODEL_O5.test('O5 提示词（中文）')).toBe(true);
    expect(MODEL_O5.test('o5＝O5 控制（Freefall 模式）')).toBe(true);
    expect(MODEL_O5.test('o5 路线（MiniCPM-o 5.5 控制 / Freefall 模式）')).toBe(false);
    expect(MODEL_O5.test('o5＝MiniCPM-o 5.5 控制（Freefall 模式）')).toBe(false);
    expect(MODEL_O5.test('o5-adapter')).toBe(false);
    expect(MODEL_O5.test('MiniCPM-o 5.5 控制')).toBe(false);
  });

  it('o5-adapter / cua / interaction 文案', () => {
    const specs = [o5ConfigSpec, cuaConfigSpec, interactionConfigSpec] as Array<{
      label?: string;
      description?: string;
      uiHints?: Record<string, { label?: string; help?: string } | undefined>;
    }>;
    const texts = specs.flatMap((spec) => specTexts(spec));
    expect(texts.length).toBeGreaterThan(20);
    const hits = texts.filter(([, text]) => MODEL_O5.test(text)).map(([key, text]) => `${key}: ${text.slice(0, 100)}`);
    expect(hits).toEqual([]);
  });
});
