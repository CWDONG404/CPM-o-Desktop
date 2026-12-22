/**
 * 能力页「每个工具只有一个主开关」的取值规则（纯函数，无 React；行组件、抽屉与单测共用）。设计 cap-design.md §2.1 / §2.2：
 * - 前台内建工具：主开关 = o5-adapter 原生键（configKey）；三层 frontend 层被单独关掉时另给警示 + 一键恢复；
 * - 前台热注册投影：主开关 = 三层 frontend 层；
 * - 前台直调：主开关 = 是否在直调清单里（关 = 移出）；frontend 层同样要开（直调与逐工具开关取交集）；
 * - 后台内建工具：有 brain-tools 原生键时写它（background 层被单独关掉时警示 + 恢复），否则写三层 background 层；
 * - 后台热注册 / MCP：主开关 = 三层 background 层。
 * skill 层对任何工具都不起作用（没有调用方传 surface='skill'），界面上不出现。
 */
import type { BrainToolAvailability, BrainToolInfo, ForegroundToolInfo, ToolSwitches } from '../../types/api';
import { BRAIN_SWITCH_TOOLS, isCapabilityManaged } from '../settings/capabilityHomes';
import { settingsHrefFrom, type LocationLike } from '../settings/feature/featureSettingsUrl';

/** 能力页用到的两层（skill 层不出现在界面上）。 */
export type ToolLayer = 'frontend' | 'background';

export type MainSwitch =
  /** 原生配置键（o5-adapter / brain-tools）；layer = 与它取 AND 的三层（被单独关掉时要提示）。 */
  | { kind: 'native'; namespace: 'o5-adapter' | 'brain-tools'; key: string; layer: ToolLayer }
  /** 三层开关的某一层本身就是主开关。 */
  | { kind: 'layer'; layer: ToolLayer }
  /** 前台直调清单成员（关 = 移出）；layer 同上。 */
  | { kind: 'direct'; layer: 'frontend' };

const BRAIN_NATIVE_KEYS: ReadonlySet<string> = new Set(Object.keys(BRAIN_SWITCH_TOOLS));
const BRAIN_KEY_BY_TOOL: ReadonlyMap<string, string> = new Map(Object.entries(BRAIN_SWITCH_TOOLS).map(([key, tool]) => [tool, key]));

export function foregroundMainSwitch(tool: Pick<ForegroundToolInfo, 'source' | 'configKey'>): MainSwitch {
  if (tool.source === 'direct') return { kind: 'direct', layer: 'frontend' };
  if (tool.source === 'builtin' && tool.configKey !== undefined) return { kind: 'native', namespace: 'o5-adapter', key: tool.configKey, layer: 'frontend' };
  return { kind: 'layer', layer: 'frontend' };
}

/**
 * 后台内建工具的 brain-tools 原生键：接口给的 switchKey 是已知 brain-tools 键就用它（todo_list / agent_status 等共用键只能从这里拿到），
 * 否则按代表工具表反查（switchKey 也可能是 'switchOverrides'——后台层被关时的兜底名——或 brain.subtaskEnabled 这类别的配置面的键）。
 * MCP / 热注册工具没有原生键。
 */
export function brainNativeKeyOf(tool: Pick<BrainToolInfo, 'name' | 'source' | 'switchKey'>): string | undefined {
  if (tool.source !== 'builtin') return undefined;
  if (tool.switchKey !== undefined && BRAIN_NATIVE_KEYS.has(tool.switchKey)) return tool.switchKey;
  return BRAIN_KEY_BY_TOOL.get(tool.name);
}

export function backgroundMainSwitch(tool: Pick<BrainToolInfo, 'name' | 'source' | 'switchKey'>): MainSwitch {
  const key = brainNativeKeyOf(tool);
  return key !== undefined ? { kind: 'native', namespace: 'brain-tools', key, layer: 'background' } : { kind: 'layer', layer: 'background' };
}

/**
 * 主开关不是那一层本身、而那一层被单独关掉了（与原生开关 / 直调清单不一致：两者取 AND，最终不生效）→ 要提示并给「恢复」。
 * 三层开关还没取到时：前台内建工具可从接口的 configuredEnabled / enabled 推断（原生开着、最终却没下发 = 前台层关了）。
 */
export function layerOverridden(
  main: MainSwitch,
  switches: Pick<ToolSwitches, ToolLayer> | undefined,
  foreground?: Pick<ForegroundToolInfo, 'configuredEnabled' | 'enabled'>,
): boolean {
  if (main.kind === 'layer') return false;
  if (switches !== undefined) return switches[main.layer] === false;
  return main.kind === 'native' && main.layer === 'frontend' && foreground !== undefined && foreground.configuredEnabled && !foreground.enabled;
}

/** 可用性怎么显示：ok 只给淡色点；缺密钥 / 不可用给 tag + 去配置；被别的配置面停用（如 brain.subtaskEnabled）给灰 tag + 去配置；被本行开关停用不另标。 */
export type AvailabilityView =
  | { kind: 'ok'; detail: string }
  | { kind: 'missing_key' | 'unavailable' | 'external_off'; detail: string; href?: string }
  | { kind: 'switched_off'; detail: string };

/**
 * 「去配置」地址（字段已归能力页管、会绕回来时只给配置面）：
 * - 页内家在能力页的面（brain-tools / agent-runner / tool-registry，settings/pageHomes）→ 能力页设置抽屉；给了当前位置 from
 *   且就在能力页时，在当前地址上叠加 ?settings=（不换 tab、不丢 #tool-<name>），否则落该面的家 tab；
 * - 其它页内家 → 那一页的抽屉；其余面 → 设置弹窗深链 /settings?ns=<ns>[&field=<key>]。
 */
export function configHref(config: BrainToolAvailability['config'], from?: LocationLike): string | undefined {
  if (config === undefined) return undefined;
  const field = config.key !== undefined && config.key !== '' && !isCapabilityManaged(config.namespace, config.key) ? config.key : undefined;
  return settingsHrefFrom(from, config.namespace, field);
}

/** from：当前位置（行组件传 useLocation()，「去配置」相对它生成，见 configHref）。 */
export function availabilityView(availability: BrainToolAvailability, from?: LocationLike): AvailabilityView {
  const { status, detail, config } = availability;
  if (status === 'ok') return { kind: 'ok', detail };
  if (status === 'disabled') {
    // brain-tools 开关 / 后台层（switchOverrides）造成的停用 = 本行主开关或层警示已经表达了
    const ownSwitch = config === undefined || config.namespace === 'brain-tools' || config.key === 'switchOverrides';
    if (ownSwitch) return { kind: 'switched_off', detail };
    const href = configHref(config, from);
    return { kind: 'external_off', detail, ...(href !== undefined ? { href } : {}) };
  }
  const href = configHref(config, from);
  return { kind: status, detail, ...(href !== undefined ? { href } : {}) };
}

/** 定义体积超过多少字符才标「定义 x 字符」（重工具提示）。 */
export const HEAVY_DEFINITION_CHARS = 3_000;

/** 字符数缩写：<1000 原样；<10k 一位小数（8.2k）；再大取整（12k）。 */
export function formatChars(chars: number): string {
  if (chars < 1_000) return String(chars);
  const k = chars / 1_000;
  return k < 10 ? `${k.toFixed(1).replace(/\.0$/, '')}k` : `${Math.round(k)}k`;
}

/** 行上要不要标定义体积（> 3000 字符）。 */
export function heavyDefinition(chars: number | undefined): string | undefined {
  return chars !== undefined && chars > HEAVY_DEFINITION_CHARS ? formatChars(chars) : undefined;
}
