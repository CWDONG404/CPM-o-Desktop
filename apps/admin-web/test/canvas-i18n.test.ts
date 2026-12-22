/**
 * 画布页的 i18n：
 * - 官方模板（tpl_official_*）的展示层本地化（pages/canvasOfficial）：换名字、换示例标签、换自定义页里的演示标签，
 *   用户改过的部分一律不动，中文界面下原样返回；
 * - zh-CN 文案包的 official 一节必须与 packages/core 的出厂种子逐字一致（admin-web 不依赖 @cpmo/core，读它的源码比对）——
 *   种子改了标签而文案包没跟，这里会红；
 * - 英文文案包的 canvas 面不许残留中文（英文界面下这一页整页英文的硬门）。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { canvas as en } from '../src/i18n/messages/en/canvas';
import { canvas as zh } from '../src/i18n/messages/zh-CN/canvas';
import { getMessages, leafPaths } from '../src/i18n/messages';
import { displayTemplate, officialTemplateKey } from '../src/pages/canvasOfficial';
import type { CanvasTemplateRecord } from '../src/store/canvases';

const CORE_SEED = path.resolve(__dirname, '../../../packages/core/src/plugins/canvas/official-templates.ts');
const CJK = /[㐀-鿿぀-ヿ]/;

const official = (key: string, overrides: Partial<CanvasTemplateRecord> = {}): CanvasTemplateRecord =>
  ({
    id: `tpl_official_${key}`,
    name: zh.official.names[key as keyof typeof zh.official.names],
    source: { kind: 'preset', preset: 'line' },
    dataExample: null,
    usageCount: 0,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  }) as CanvasTemplateRecord;

describe('zh-CN 文案包的官方模板原文 = core 的出厂种子', () => {
  const source = readFileSync(CORE_SEED, 'utf8');

  it('名字与示例标签逐字相同（种子里的中文字面量一个不多一个不少）', () => {
    // 单行内的带中文单引号字面量 = 种子里的名字与标签（跨行的匹配是注释 / 模板串，排除掉）
    const quoted = new Set([...source.matchAll(/'([^'\n]*[一-鿿][^'\n]*)'/g)].map((match) => match[1]!));
    const packed = new Set<string>([
      ...Object.values(zh.official.names),
      // 正弦波的两个滑块标签写在自定义页代码（模板字符串）里，不是单引号字面量，单独核对
      ...Object.entries(zh.official.samples).flatMap(([key, labels]) => (key === 'sine' ? [] : Object.values(labels))),
    ]);
    expect([...quoted].sort()).toEqual([...packed].sort());
  });

  it('正弦波演示的滑块标签在种子代码里', () => {
    expect(source).toContain(zh.official.samples.sine.frequency);
    expect(source).toContain(zh.official.samples.sine.amplitude);
  });

  it('官方 id 前缀与文案 key 对得上（种子新增模板必须补文案）', () => {
    const ids = [...source.matchAll(/OFFICIAL_CANVAS_TEMPLATE_PREFIX\}(\w+)`/g)].map((match) => match[1]!);
    expect(ids.sort()).toEqual(Object.keys(zh.official.names).sort());
  });
});

describe('officialTemplateKey', () => {
  it('只认 tpl_official_ 前缀里有文案的那几个', () => {
    expect(officialTemplateKey({ id: 'tpl_official_line' })).toBe('line');
    expect(officialTemplateKey({ id: 'tpl_official_unknown' })).toBeNull();
    expect(officialTemplateKey({ id: 'tpl_ab12' })).toBeNull();
  });
});

describe('displayTemplate（展示层本地化）', () => {
  it('英文：官方模板换名字，示例标签整串替换，数值与结构不动', () => {
    const record = official('line', {
      source: { kind: 'preset', preset: 'line' },
      dataExample: { points: [{ label: '周一', value: 12 }, { label: '周三', value: 14 }], unit: '' },
    });
    const shown = displayTemplate(record, en);
    expect(shown.name).toBe('Line chart');
    expect(shown.dataExample).toEqual({ points: [{ label: 'Mon', value: 12 }, { label: 'Wed', value: 14 }], unit: '' });
    // 库里的记录一个字没变
    expect(record.name).toBe('折线图');
    expect((record.dataExample as { points: Array<{ label: string }> }).points[0]!.label).toBe('周一');
  });

  it('英文：正弦波演示的滑块标签跟着换，代码结构与接口调用不动', () => {
    const code = {
      height: 300,
      html: '<div>频率 <input id="f"> 振幅 <input id="a"></div>',
      js: "var f=document.getElementById('f');",
    };
    const shown = displayTemplate(official('sine', { source: { kind: 'custom', code } }), en);
    expect(shown.source).toEqual({
      kind: 'custom',
      code: { height: 300, html: '<div>Frequency <input id="f"> Amplitude <input id="a"></div>', js: "var f=document.getElementById('f');" },
    });
  });

  it('用户改过的名字 / 标签原样保留（只替换与出厂逐字相同的）', () => {
    const record = official('pie', {
      name: '季度占比',
      source: { kind: 'preset', preset: 'pie' },
      dataExample: { points: [{ label: '华东', value: 45 }, { label: '甲', value: 30 }] },
    });
    const shown = displayTemplate(record, en);
    expect(shown.name).toBe('季度占比');
    expect(shown.dataExample).toEqual({ points: [{ label: '华东', value: 45 }, { label: 'A', value: 30 }] });
  });

  it('中文界面与非官方模板：返回原记录（引用不变，预览不白跑）', () => {
    const record = official('line', { dataExample: { points: [{ label: '周一', value: 1 }] } });
    expect(displayTemplate(record, zh)).toBe(record);
    const mine = { ...record, id: 'tpl_ab12', name: '周报柱状图' };
    expect(displayTemplate(mine, en)).toBe(mine);
  });
});

describe('英文文案包', () => {
  it('canvas 面没有中日文残留', () => {
    const messages = getMessages('en').canvas as unknown as Record<string, unknown>;
    const offenders = leafPaths(messages)
      .map((leafPath) => {
        const leaf = leafPath.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown>)[key], messages);
        const text = typeof leaf === 'function' ? (leaf as (...args: unknown[]) => string)(1, 'x') : leaf;
        return [leafPath, typeof text === 'string' ? text : ''] as const;
      })
      .filter(([, text]) => CJK.test(text))
      .map(([leafPath]) => leafPath);
    expect(offenders).toEqual([]);
  });
});
