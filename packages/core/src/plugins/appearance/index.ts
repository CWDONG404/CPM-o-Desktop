/**
 * appearance 插件 —— 界面外观偏好（纯配置面，不带运行时逻辑）。
 *
 * - 配置 namespace 'appearance'：
 *   - theme = glass（默认：液态玻璃，观感更好，占用更多 GPU / 电量）| standard（关闭液态玻璃，回到标准界面，资源占用更低）；
 *   - palette = 配色方案 id（默认 ocean 海盐蓝），两种界面风格都按它上色；
 *   - transparency = 液态玻璃的透明度，0–100 的整数（0＝最实，100＝最通透；默认 50＝改版时的观感），只在玻璃档生效；
 * - 消费方：
 *   - admin-web 按生效风格与配色切主题（颜色常量在模块载入时解析，切换 = 写配置后整页重载）；
 *     透明度只改透明度（不涉及颜色常量），拖动即时生效、不重载；
 *     前端 theme/palettes.ts 的方案 id 必须与 APPEARANCE_PALETTE_IDS 逐项一致（有单测守）；
 *   - 桌面入口（admin-server desktop.ts）把生效值经 stdout `[cpm-harness:appearance] {…}` 通知壳，
 *     壳据此加 / 撤原生窗口材质（macOS 26+ Liquid Glass、更早的 macOS 原生毛玻璃、Windows Mica / Acrylic），
 *     并按 isDarkPalette(palette) 定窗口明暗；
 * - 与其他配置同口径：配置文件 > 设置页 > 默认；配置文件写了哪个键，设置页那一项只读；
 *   配置文件里的非法值启动时由配置中心剔除并告警，配置中心（DB）里的非法值在注册前回落默认并告警（tidyStoredAppearance）；
 *   透明度的越界 / 非整数数值不剔除而是夹到 0–100 取整并告警（见 normalizeTransparency / tidyStoredAppearance / onConfigChanged）；
 * - enabled=false 只是强制标准界面，配色照常生效（关掉液态玻璃是为了省资源，不该顺带变色）；
 * - 系统开了「减少透明度」时由消费方自行按标准显示（这里只存偏好，不猜环境）。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import { CONFIG_INITIAL_VERSION } from '../../constants';
import type { ConfigService } from '../../services/config';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';

/** 配置 namespace（admin-server / 前端按它读写）。 */
export const APPEARANCE_NAMESPACE = 'appearance';

/** 界面风格词表。 */
export const APPEARANCE_THEMES = ['standard', 'glass'] as const;
export type AppearanceTheme = (typeof APPEARANCE_THEMES)[number];
/** 默认界面风格：液态玻璃（设置页可关，回到标准界面）。 */
export const DEFAULT_APPEARANCE_THEME: AppearanceTheme = 'glass';

/**
 * 配色方案 id（顺序即设置页卡片顺序：默认的海盐蓝在前，改版前的陶土其次）。
 * 前端 admin-web theme/palettes.ts 的方案表与之逐项一致；新增 / 下线方案两边同时改。
 */
export const APPEARANCE_PALETTE_IDS = ['ocean', 'terracotta', 'mint', 'violet', 'rose', 'graphite', 'aurora', 'cyber', 'nebula'] as const;
export type AppearancePaletteId = (typeof APPEARANCE_PALETTE_IDS)[number];
/** 默认配色：海盐蓝。 */
export const DEFAULT_APPEARANCE_PALETTE: AppearancePaletteId = 'ocean';

/** 暗色方案（前端走 antd darkAlgorithm + color-scheme: dark；桌面壳据此把窗口设成深色外观）。 */
export const DARK_PALETTE_IDS = ['cyber', 'nebula'] as const satisfies readonly AppearancePaletteId[];
export type DarkPaletteId = (typeof DARK_PALETTE_IDS)[number];

export function isAppearanceTheme(value: unknown): value is AppearanceTheme {
  return typeof value === 'string' && (APPEARANCE_THEMES as readonly string[]).includes(value);
}

export function isAppearancePaletteId(value: unknown): value is AppearancePaletteId {
  return typeof value === 'string' && (APPEARANCE_PALETTE_IDS as readonly string[]).includes(value);
}

/** 是否暗色方案（未知值一律 false = 浅色，与老 sidecar 不带明暗字段时同口径）。 */
export function isDarkPalette(id: unknown): id is DarkPaletteId {
  return typeof id === 'string' && (DARK_PALETTE_IDS as readonly string[]).includes(id);
}

/** 透明度取值范围：0＝最实（最不透明），100＝最通透。 */
export const APPEARANCE_TRANSPARENCY_MIN = 0;
export const APPEARANCE_TRANSPARENCY_MAX = 100;
/**
 * 默认透明度 = 改版时的观感（各配色当前的雾与玻璃底就是这一档；前端 CSS 以 50 为不动点，有单测守）。
 * 前端 admin-web theme/appearance.ts 的 DEFAULT_TRANSPARENCY 与之一致。
 */
export const DEFAULT_APPEARANCE_TRANSPARENCY = 50;

/** 透明度规范化：有限数值夹到 0–100 并取整；不是数值（字符串 / NaN / 无穷 / 其他类型）回 undefined。 */
export function normalizeTransparency(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(APPEARANCE_TRANSPARENCY_MAX, Math.max(APPEARANCE_TRANSPARENCY_MIN, Math.round(value)));
}

export const appearanceConfigSpec = defineConfigSpec({
  namespace: APPEARANCE_NAMESPACE,
  label: '外观',
  description:
    '界面风格、配色与透明度。液态玻璃（默认）观感更好，占用更多 GPU / 电量；关闭后回到标准界面，资源占用更低。配色对两种界面风格都生效；透明度只在液态玻璃下生效。',
  schema: z.object({
    enabled: z.boolean(),
    theme: z.enum(APPEARANCE_THEMES),
    palette: z.enum(APPEARANCE_PALETTE_IDS),
    // 不在 schema 里设上下界：越界 / 非整数的数值要「夹到边界 + 告警」而不是被剔除回落默认（配置文件里写 120 的人要的是最通透）；
    // 生效值一律经 normalizeTransparency（AppearanceSettings.transparency、前端解析同口径），库里的越界值注册前 / 写入后就地改写
    transparency: z.number().finite(),
  }),
  defaults: {
    enabled: true,
    theme: DEFAULT_APPEARANCE_THEME,
    palette: DEFAULT_APPEARANCE_PALETTE,
    transparency: DEFAULT_APPEARANCE_TRANSPARENCY,
  },
  uiHints: {
    // 自带 enabled（不用基类缺省的「插件级开关」文案）：关掉等价于强制标准界面
    enabled: {
      label: '应用外观设置',
      help: '关闭后忽略「界面风格」，一律使用标准界面；配色照常生效。',
      tier: 'advanced',
    },
    theme: {
      label: '界面风格',
      help:
        'glass＝液态玻璃（默认）：窗口与面板半透明玻璃质感——macOS 26 及以上用系统原生 Liquid Glass，更早的 macOS 用原生毛玻璃，' +
        'Windows 11 用 Mica，浏览器里由 CSS 绘制；观感更好，占用更多 GPU / 电量。' +
        'standard＝标准：关闭液态玻璃，回到标准界面，资源占用更低。系统开启「减少透明度」时自动按标准显示。切换后界面会刷新。',
      tier: 'common',
    },
    palette: {
      label: '配色',
      help:
        'ocean＝海盐蓝（默认）；terracotta＝陶土；mint＝薄荷；violet＝星云紫；rose＝樱花；graphite＝石墨；' +
        'aurora＝极光（渐变）；cyber＝霓虹（暗色）；nebula＝深空（暗色）。标准界面与液态玻璃都按所选配色上色；切换后界面会刷新。',
      tier: 'common',
    },
    transparency: {
      label: '透明度',
      help:
        '液态玻璃的透明度，0–100 的整数：0＝最实，100＝最通透，默认 50（即各配色原本的观感）。桌面客户端里（窗口用系统原生材质时）主要调窗口玻璃上那层雾，' +
        '也就是桌面透出多少；卡片、面板、气泡、输入框与弹层的玻璃底只小幅跟着变，并且不低于可读下限。浏览器里窗口后面没有桌面可透，只调卡片与面板的玻璃底。' +
        '标准界面、系统开启「减少透明度」时不生效。越界或非整数的值按 0–100 夹紧取整并告警。拖动即时生效，界面不刷新。',
      tier: 'common',
    },
  },
});

type Warn = (message: string) => void;

// eslint-disable-next-line no-console
const defaultWarn: Warn = (message) => console.warn(message);

/** theme 默认值改为 glass 之前，seedDefaults 落下的旧种子值。 */
const LEGACY_THEME_SEED: AppearanceTheme = 'standard';

/**
 * 注册前整理配置中心（DB）里的 appearance 行（apply 里、构造 AppearanceSettings 之前调用；删掉的行随后由基类按当前默认值补种）：
 * - 非法取值（旧 / 新版本留下的未知风格或配色、手改库）：删行回落默认并告警——否则 zod 枚举校验会让整个配置面解析失败；
 * - 默认风格由 standard 改为 glass：从未被设置页 / API 改过的旧种子（version=1 且值为 standard）删行、随新默认值；
 *   用户显式选过的（version>1）保留。
 * - 透明度：不是数值的删行回落默认并告警；越界 / 非整数的数值夹到 0–100 取整后就地改写并告警（不回落默认）。
 * 配置文件层的非法值不归这里管（启动时由配置中心通用校验剔除并告警，文件优先规则不变）；唯一例外是透明度的越界 / 非整数数值：
 * 文件层改不了，这里只告警一行「按夹紧后的值生效」（生效值由 normalizeTransparency 夹紧，设置页照常只读）。任何异常吞掉——不拦启动。
 */
export function tidyStoredAppearance(service: ConfigService, warn: Warn = defaultWarn): void {
  const checks = [
    { key: 'theme', valid: isAppearanceTheme, fallback: DEFAULT_APPEARANCE_THEME },
    { key: 'palette', valid: isAppearancePaletteId, fallback: DEFAULT_APPEARANCE_PALETTE },
  ] as const;
  try {
    tidyStoredTransparency(service, warn);
    for (const { key, valid, fallback } of checks) {
      if (!service.hasDb(APPEARANCE_NAMESPACE, key)) continue;
      const value = service.getDb(APPEARANCE_NAMESPACE, key);
      if (!valid(value)) {
        if (service.deleteDbKey(APPEARANCE_NAMESPACE, key)) {
          warn(`[appearance] 配置中心里的 ${APPEARANCE_NAMESPACE}.${key}=${JSON.stringify(value)} 不是有效取值，已回落默认 ${fallback}`);
        }
        continue;
      }
      const untouchedSeed = service.dbVersion(APPEARANCE_NAMESPACE, key) <= CONFIG_INITIAL_VERSION;
      if (key === 'theme' && value === LEGACY_THEME_SEED && untouchedSeed && service.deleteDbKey(APPEARANCE_NAMESPACE, key)) {
        warn(`[appearance] 默认界面风格已改为 ${DEFAULT_APPEARANCE_THEME}：从未改过的旧种子 ${APPEARANCE_NAMESPACE}.theme=${LEGACY_THEME_SEED} 随新默认值`);
      }
    }
  } catch (error) {
    warn(`[appearance] 整理外观配置失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
  }
}

const TRANSPARENCY_KEY = 'transparency';
const TRANSPARENCY_RANGE = `${APPEARANCE_TRANSPARENCY_MIN}–${APPEARANCE_TRANSPARENCY_MAX}`;

/**
 * 配置中心（DB）里的透明度行：不是数值 → 删行回落默认；越界 / 非整数 → 就地改写成夹紧取整后的值。各告警一行。
 * 配置文件里的越界 / 非整数数值只告警（文件层不可写；生效值同样按 normalizeTransparency 夹紧）。
 * 注册前（tidyStoredAppearance）与每次写入后（AppearanceSettings.onConfigChanged：设置页 / API 写了越界值）都走这里。
 */
export function tidyStoredTransparency(service: ConfigService, warn: Warn = defaultWarn, options: { file?: boolean } = {}): void {
  const key = `${APPEARANCE_NAMESPACE}.${TRANSPARENCY_KEY}`;
  if (service.hasDb(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY)) {
    const value = service.getDb(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY);
    const normalized = normalizeTransparency(value);
    if (normalized === undefined) {
      if (service.deleteDbKey(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY)) {
        warn(`[appearance] 配置中心里的 ${key}=${JSON.stringify(value)} 不是有效取值，已回落默认 ${DEFAULT_APPEARANCE_TRANSPARENCY}`);
      }
    } else if (normalized !== value) {
      service.set(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY, normalized);
      warn(`[appearance] 配置中心里的 ${key}=${JSON.stringify(value)} 超出 ${TRANSPARENCY_RANGE} 或不是整数，已改为 ${normalized}`);
    }
  }
  if (options.file !== false && service.hasFile(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY)) {
    const value = service.getFile(APPEARANCE_NAMESPACE, TRANSPARENCY_KEY);
    const normalized = normalizeTransparency(value);
    // 不是数值的由配置中心的文件层校验剔除并告警（[config-file] 忽略 …），这里不重复
    if (normalized !== undefined && normalized !== value) {
      warn(`[appearance] 配置文件里的 ${key}=${JSON.stringify(value)} 超出 ${TRANSPARENCY_RANGE} 或不是整数，按 ${normalized} 生效（请改配置文件）`);
    }
  }
}

export class AppearanceSettings extends ConfigurablePlugin<typeof appearanceConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, appearanceConfigSpec);
  }

  /** 生效风格：模块停用时一律 standard。 */
  get theme(): AppearanceTheme {
    return this.enabled ? this.config.theme : 'standard';
  }

  /** 生效配色（模块停用不影响配色）。 */
  get palette(): AppearancePaletteId {
    return this.config.palette;
  }

  /** 生效配色是否暗色方案（桌面壳窗口明暗）。 */
  get dark(): boolean {
    return isDarkPalette(this.palette);
  }

  /** 生效透明度（0–100 整数；越界 / 非整数的存量值夹紧取整）。只在液态玻璃档有视觉效果，这里不按风格折算。 */
  get transparency(): number {
    return normalizeTransparency(this.config.transparency) ?? DEFAULT_APPEARANCE_TRANSPARENCY;
  }

  /** 设置页 / API 写进越界或非整数的透明度（schema 只要求是有限数值）：就地改写成夹紧取整后的值并告警一行。 */
  protected override onConfigChanged(): void {
    try {
      tidyStoredTransparency(this.ctx.configCenter, defaultWarn, { file: false });
    } catch (error) {
      defaultWarn(`[appearance] 整理透明度失败（已跳过）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
}

declare module 'cordis' {
  interface Context {
    appearance: AppearanceSettings;
  }
}

export const name = 'appearance';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
};

export function apply(ctx: Context): void {
  tidyStoredAppearance(ctx.configCenter);
  ctx.provide('appearance', new AppearanceSettings(ctx));
}
