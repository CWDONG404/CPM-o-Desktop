/**
 * tokens.ts / antdTheme.ts 的色常量在模块载入时按 window.__CPM_PALETTE__ 取值（每个用例重新载入模块）：
 * - 陶土方案：两份模块的导出与「没有方案对象」时逐字节相同（= 改造前的原值；陶土 + 标准档逐像素不变的前提）；
 * - 其余方案：强调色 / 底色 / 文字随方案，类别色不变；状态色按明暗取（浅色方案 = 原值，暗色方案亮一档）；AntD 两套主题都只有具体色值（没有 var()）；
 * - 暗色方案：两套主题都加 darkAlgorithm + 中性色种子，亮强调色上的字换深色；状态色 = STATUS_DARK（与以前玻璃档暗色的调亮值同值）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { theme } from 'antd';
import { PALETTES, STATUS_DARK, STATUS_LIGHT, derivePalette, getPalette, toCachedPalette } from '../src/theme/palettes';

async function loadWith(palette: unknown) {
  vi.resetModules();
  (globalThis as { __CPM_PALETTE__?: unknown }).__CPM_PALETTE__ = palette;
  const tokens = await import('../src/theme/tokens');
  const antd = await import('../src/theme/antdTheme');
  return { tokens, antd };
}

/** 模块导出的可序列化快照（函数去掉）。 */
const snapshot = (mod: Record<string, unknown>) => JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(mod).filter(([, v]) => typeof v !== 'function'))));

afterEach(() => {
  delete (globalThis as { __CPM_PALETTE__?: unknown }).__CPM_PALETTE__;
  vi.resetModules();
});

describe('配色常量', () => {
  it('陶土方案 = 没有方案对象（改造前原值），逐字节相同', async () => {
    const plain = await loadWith(undefined);
    const terracotta = await loadWith(toCachedPalette(derivePalette(getPalette('terracotta'))));
    expect(snapshot(terracotta.tokens)).toEqual(snapshot(plain.tokens));
    expect(JSON.stringify(terracotta.antd.antdTheme)).toBe(JSON.stringify(plain.antd.antdTheme));
    expect(JSON.stringify(terracotta.antd.antdGlassTheme)).toBe(JSON.stringify(plain.antd.antdGlassTheme));
    expect(plain.antd.antdTheme.algorithm).toBeUndefined();
  });

  it('只认方案对象里的 id（缓存里的色值不信）；不认识的 id → 原值', async () => {
    const forged = await loadWith({ ...toCachedPalette(derivePalette(getPalette('mint'))), tokens: { accent: '#000000' } });
    expect(forged.tokens.ACCENT).toBe(getPalette('mint').tokens.accent);
    const unknown = await loadWith({ id: 'neon' });
    expect(unknown.tokens.ACCENT).toBe('#D97757');
  });

  it.each(PALETTES.filter((p) => p.id !== 'terracotta').map((p) => [p.id, p] as const))('%s：常量随方案，状态色按明暗取、类别色不变，AntD 主题只有具体色值', async (id, p) => {
    const { tokens, antd } = await loadWith({ id });
    expect(tokens.ACCENT).toBe(p.tokens.accent);
    expect(tokens.ACCENT_HOVER).toBe(p.tokens.accentHover);
    expect(tokens.ACCENT_ACTIVE).toBe(p.tokens.accentActive);
    expect(tokens.BG_LAYOUT_RAW).toBe(p.tokens.bgLayout);
    expect(tokens.BG_LAYOUT).toBe(`var(--cpm-bg-layout, ${p.tokens.bgLayout})`);
    expect(tokens.TEXT_PRIMARY_RAW).toBe(p.tokens.textPrimary);
    expect(tokens.SIDER_BG).toBe(p.tokens.siderBg);
    expect(tokens.LANE_COLORS.speak).toBe(p.tokens.accent);
    expect(tokens.LANE_COLORS.muted).toBe(p.tokens.borderSubtle);
    const status = p.dark ? STATUS_DARK : STATUS_LIGHT;
    expect([tokens.STATUS_OK, tokens.STATUS_WARNING, tokens.STATUS_CRITICAL]).toEqual([status.ok, status.warning, status.critical]);
    expect([tokens.STATUS_OK_FILL, tokens.STATUS_WARNING_FILL, tokens.STATUS_CRITICAL_FILL]).toEqual([status.okFill, status.warningFill, status.criticalFill]);
    expect([tokens.STATUS_OK_BG, tokens.STATUS_WARNING_BG, tokens.STATUS_CRITICAL_BG]).toEqual([status.okBg, status.warningBg, status.criticalBg]);
    // 字 / 实心点要能拼 `${X}33` 这类透明度（侧栏会话点光圈、诊断页边框）：恒为 #rrggbb；白字徽标底恒为原值深红
    for (const color of [tokens.STATUS_OK, tokens.STATUS_WARNING, tokens.STATUS_CRITICAL, tokens.STATUS_OK_FILL, tokens.STATUS_WARNING_FILL, tokens.STATUS_CRITICAL_FILL]) expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(tokens.STATUS_CRITICAL_BADGE).toBe('#b91c1c');
    expect(tokens.statusTint('critical', '#FCECEC')).toBe(p.dark ? status.criticalBg : '#FCECEC');
    expect(tokens.SEGMENT_COLORS.delegation_llm_ms).toBe('#0072b2');
    for (const palette of [tokens.LANE_COLORS, tokens.SEGMENT_COLORS, tokens.TRACK_VIDEO_COLORS, tokens.AUDIO_TIER_COLORS]) {
      for (const color of Object.values(palette)) expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    }
    expect(JSON.stringify(antd.antdTheme)).not.toContain('var(');
    expect(JSON.stringify(antd.antdGlassTheme)).not.toContain('var(');
    expect(antd.antdTheme.token?.colorPrimary).toBe(p.tokens.accent);
    expect(antd.antdTheme.token?.colorPrimaryActive).toBe(p.tokens.accentActive);
    expect(antd.antdGlassTheme.token?.colorBgContainer).toBe(p.tokens.glassFill);
    expect(antd.GLASS_BORDER).toBe(p.tokens.glassBorder);
    // 玻璃档里的暖墨 / 阴影换成方案色：陶土原值一个不剩
    expect(JSON.stringify(antd.antdGlassTheme)).not.toMatch(/41, 38, 27|38, 36, 30|255, 253, 248/);
    const dark = p.dark;
    expect(antd.antdTheme.algorithm === theme.darkAlgorithm).toBe(dark);
    expect(antd.antdGlassTheme.algorithm === theme.darkAlgorithm).toBe(dark);
  });

  it('暗色方案：中性色种子 = 页面底 / 主文字；亮强调色上的字 = 深色页面底；阴影用黑', async () => {
    const { antd } = await loadWith({ id: 'cyber' });
    const cyber = getPalette('cyber').tokens;
    expect(antd.antdTheme.token).toMatchObject({ colorBgBase: cyber.bgLayout, colorTextBase: cyber.textPrimary, colorTextLightSolid: cyber.bgLayout });
    expect(antd.antdGlassTheme.token?.boxShadow).toContain('rgba(0, 0, 0, 0.08)');
    // 状态色：暗色方案亮一档（字 400 档 / 实心 500 档 / 浅底 12%），与以前 palettes.css 玻璃档暗色按内联色值调亮的值逐字相同
    const { tokens } = await loadWith({ id: 'nebula' });
    expect([tokens.STATUS_OK, tokens.STATUS_WARNING, tokens.STATUS_CRITICAL]).toEqual(['#4ade80', '#fbbf24', '#f87171']);
    expect([tokens.STATUS_OK_FILL, tokens.STATUS_WARNING_FILL, tokens.STATUS_CRITICAL_FILL]).toEqual(['#22c55e', '#f59e0b', '#ef4444']);
    expect([tokens.STATUS_OK_BG, tokens.STATUS_WARNING_BG, tokens.STATUS_CRITICAL_BG]).toEqual(['rgba(34, 197, 94, 0.12)', 'rgba(245, 158, 11, 0.12)', 'rgba(239, 68, 68, 0.12)']);
    const ocean = await loadWith({ id: 'ocean' });
    expect(ocean.antd.antdTheme.token).not.toHaveProperty('colorTextLightSolid');
    expect(ocean.antd.antdTheme.token).not.toHaveProperty('colorBgBase');
  });
});
