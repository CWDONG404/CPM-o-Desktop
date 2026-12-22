/**
 * index.html 配色首帧脚本（<script data-cpm-first-frame="palette">）：
 * - 内联的缺省方案快照 = derivePalette(ocean) 的序列化结果、内联方案清单 = PALETTE_IDS（改了 palettes.ts 要同步，失败信息里给新值）；
 * - 有效缓存按缓存摆；没缓存 / 坏缓存 / 不认识的方案 / localStorage 抛错 → 缺省方案；变量名 / 值的过滤与 paletteStyleText 同口径；
 * - 摆出来的东西：window.__CPM_PALETTE__、<html data-cpm-palette [data-cpm-dark]>、<style data-cpm-palette-vars>。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PALETTE_ID,
  PALETTE_CACHE_KEY,
  PALETTE_IDS,
  PALETTE_STYLE_ATTR,
  derivePalette,
  getPalette,
  paletteStyleText,
  serializePalette,
  toCachedPalette,
  type CachedPalette,
} from '../src/theme/palettes';

const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const script = /<script data-cpm-first-frame="palette">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

interface FirstFrameOut {
  attrs: Record<string, string>;
  styles: Array<{ attrs: Record<string, string>; text: string }>;
  palette: unknown;
  parent: 'head' | 'root';
}

function runPaletteFirstFrame(opts: { cache?: string | null; throwOnRead?: boolean; noHead?: boolean } = {}): FirstFrameOut {
  const attrs: Record<string, string> = {};
  const styles: FirstFrameOut['styles'] = [];
  let parent: FirstFrameOut['parent'] = 'head';
  const makeStyle = () => {
    const el = { attrs: {} as Record<string, string>, text: '', setAttribute(k: string, v: string) { el.attrs[k] = v; }, set textContent(v: string) { el.text = v; }, get textContent() { return el.text; } };
    return el;
  };
  const root = { setAttribute: (k: string, v: string) => (attrs[k] = v), removeAttribute: (k: string) => delete attrs[k], appendChild: (el: ReturnType<typeof makeStyle>) => { parent = 'root'; styles.push({ attrs: el.attrs, text: el.text }); } };
  const head = { appendChild: (el: ReturnType<typeof makeStyle>) => { parent = 'head'; styles.push({ attrs: el.attrs, text: el.text }); } };
  const win: Record<string, unknown> = {};
  const sandbox: Record<string, unknown> = {
    window: win,
    document: { documentElement: root, head: opts.noHead ? null : head, createElement: () => makeStyle() },
    localStorage: {
      getItem: (key: string) => {
        if (opts.throwOnRead) throw new Error('SecurityError');
        return key === PALETTE_CACHE_KEY ? (opts.cache ?? null) : null;
      },
    },
    JSON,
    Object,
  };
  vm.runInNewContext(script, sandbox);
  return { attrs, styles, palette: win.__CPM_PALETTE__, parent };
}

const OCEAN = toCachedPalette(derivePalette(getPalette(DEFAULT_PALETTE_ID)));

describe('配色首帧脚本', () => {
  it('存在，且内联的方案清单 = PALETTE_IDS、缺省方案快照 = derivePalette(ocean)', () => {
    expect(script).toContain(PALETTE_CACHE_KEY);
    const ids = /var IDS = (\[[^\]]*\]);/.exec(script)?.[1];
    expect(ids && JSON.parse(ids.replace(/'/g, '"'))).toEqual([...PALETTE_IDS]);
    const inline = /var DEFAULT = (\{.*\});\n/.exec(script)?.[1] ?? '';
    // 失败时把这一行贴回 index.html：
    expect(inline, `index.html 里的 DEFAULT 应为：\n${serializePalette(derivePalette(getPalette(DEFAULT_PALETTE_ID)))}`).toBe(serializePalette(derivePalette(getPalette(DEFAULT_PALETTE_ID))));
  });

  it('没有缓存：缺省方案（ocean），样式文本与 paletteStyleText 同口径，不写 data-cpm-dark', () => {
    const out = runPaletteFirstFrame();
    expect(out.attrs).toEqual({ 'data-cpm-palette': 'ocean' });
    expect(out.styles).toHaveLength(1);
    expect(out.styles[0]).toEqual({ attrs: { [PALETTE_STYLE_ATTR]: '' }, text: paletteStyleText(OCEAN) });
    expect(JSON.parse(JSON.stringify(out.palette))).toEqual(OCEAN);
    expect(out.parent).toBe('head');
  });

  it('有效缓存（暗色 cyber）：按缓存摆，加 data-cpm-dark 与 color-scheme: dark', () => {
    const cyber = toCachedPalette(derivePalette(getPalette('cyber')));
    const out = runPaletteFirstFrame({ cache: JSON.stringify(cyber) });
    expect(out.attrs).toEqual({ 'data-cpm-palette': 'cyber', 'data-cpm-dark': '' });
    expect(out.styles[0]!.text).toBe(paletteStyleText(cyber));
    expect(out.styles[0]!.text).toContain('color-scheme:dark;');
    expect((out.palette as CachedPalette).id).toBe('cyber');
  });

  it.each([
    ['坏 JSON', '{bad'],
    ['null', 'null'],
    ['版本不符', JSON.stringify({ ...OCEAN, v: 2, id: 'mint' })],
    ['不认识的方案', JSON.stringify({ ...OCEAN, id: 'neon' })],
    ['没有 vars', JSON.stringify({ v: 1, id: 'mint', dark: false })],
  ])('%s → 缺省方案', (_name, cache) => {
    const out = runPaletteFirstFrame({ cache });
    expect(out.attrs['data-cpm-palette']).toBe('ocean');
    expect(out.styles[0]!.text).toBe(paletteStyleText(OCEAN));
  });

  it('localStorage 读抛错 → 缺省方案；没有 head 时挂到 <html>', () => {
    expect(runPaletteFirstFrame({ throwOnRead: true }).attrs['data-cpm-palette']).toBe('ocean');
    expect(runPaletteFirstFrame({ noHead: true }).parent).toBe('root');
  });

  it('缓存里的变量按名字 / 值过滤（只收 --cpm-pal-*，挡掉 ; { } < > \\）', () => {
    const forged = { v: 1, id: 'mint', dark: false, accentGradient: null, tokens: {}, vars: { '--cpm-pal-accent': '#123456', '--x': 'red', '--cpm-pal-bad': 'red;}html{display:none', '--cpm-pal-ok-rgb': '1, 2, 3' } };
    const out = runPaletteFirstFrame({ cache: JSON.stringify(forged) });
    expect(out.styles[0]!.text).toBe(':where(:root){--cpm-pal-accent:#123456;--cpm-pal-ok-rgb:1, 2, 3;}');
    expect(out.styles[0]!.text).toBe(paletteStyleText(forged));
  });
});
