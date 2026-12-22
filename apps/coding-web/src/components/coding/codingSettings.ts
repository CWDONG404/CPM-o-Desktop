/**
 * coding 前台设置页的纯逻辑：读配置面里的字段、档位覆盖表的合并写法、适配器状态的一句话、表单改了哪些键。
 * 写配置走 PUT /config/:ns（只带改了的键；服务端按键合并，配置文件锁定的键返回 400）。
 */
import type { AgentCliStatus, ConfigNamespaceDescriptor } from '@cpmo/protocol';
import type { Messages } from '../../i18n/messages';

export type SettingsText = Messages['coding']['settings'];
export type ProfileOverrides = Record<string, Record<string, unknown>>;

/** 本页涉及的配置面与键（namespace → keys）。 */
export const SETTINGS_KEYS = {
  'coding-agent': ['enabled', 'sessionReuseMinutes', 'summaryMaxChars', 'maxFollowUpRounds', 'worktreeRoot', 'extraInstructions', 'delegateAgentParam', 'sessionOpenerEnabled', 'delegateOnlyTools', 'photoTool', 'foregroundPromptEnabled', 'permissionTier'],
  permission: ['tier'],
  'o5-adapter': ['standaloneEnabled'],
  interaction: ['targetNamingContractEnabled'],
} as const;

export type SettingsNamespace = keyof typeof SETTINGS_KEYS;
/** 表单字段名 = `<namespace>.<key>`（antd Form 的 name 用数组 [ns, key]）。 */
export type SettingsValues = { [N in SettingsNamespace]?: Record<string, unknown> };

export interface FieldState {
  value: unknown;
  /** 配置文件提供：只读。 */
  locked: boolean;
}

export function fieldOf(descriptor: ConfigNamespaceDescriptor | undefined, key: string): FieldState | undefined {
  const field = descriptor?.fields.find((item) => item.key === key);
  return field === undefined ? undefined : { value: field.value, locked: field.source === 'file' };
}

/** 各配置面当前值 → 表单初值（描述缺失的键不放，表单里显示为空）。 */
export function initialValues(descriptors: Partial<Record<SettingsNamespace, ConfigNamespaceDescriptor>>): SettingsValues {
  const out: SettingsValues = {};
  for (const namespace of Object.keys(SETTINGS_KEYS) as SettingsNamespace[]) {
    const values: Record<string, unknown> = {};
    for (const key of SETTINGS_KEYS[namespace]) {
      const field = fieldOf(descriptors[namespace], key);
      if (field !== undefined) values[key] = field.value;
    }
    out[namespace] = values;
  }
  return out;
}

/** 表单与初值相比改了的键（按配置面分组；没改的配置面不出现；锁定键跳过）。 */
export function changedValues(
  before: SettingsValues,
  after: SettingsValues,
  locked: (namespace: SettingsNamespace, key: string) => boolean = () => false,
): Partial<Record<SettingsNamespace, Record<string, unknown>>> {
  const out: Partial<Record<SettingsNamespace, Record<string, unknown>>> = {};
  for (const namespace of Object.keys(SETTINGS_KEYS) as SettingsNamespace[]) {
    for (const key of SETTINGS_KEYS[namespace]) {
      const next = after[namespace]?.[key];
      if (next === undefined || locked(namespace, key)) continue;
      if (JSON.stringify(next) === JSON.stringify(before[namespace]?.[key])) continue;
      (out[namespace] ??= {})[key] = next;
    }
  }
  return out;
}

function overridesOf(current: unknown): ProfileOverrides {
  return typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as ProfileOverrides) : {};
}

/** 启停一个档位后的完整覆盖表（只改该档位的 enabled，其余档位与字段原样保留）——与管理界面同一写法。 */
export function withProfileEnabled(current: unknown, name: string, enabled: boolean): ProfileOverrides {
  const base = overridesOf(current);
  return { ...base, [name]: { ...(base[name] ?? {}), enabled } };
}

/** 档位覆盖表里写的 binPath（没写 = 跟随默认命令名）。 */
export function binPathOverride(current: unknown, name: string): string | undefined {
  const value = overridesOf(current)[name]?.binPath;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** 改 / 清掉一个档位的 binPath（undefined = 删掉这一项，回到默认命令名；删空的档位整条去掉）。其余原样保留。 */
export function withProfileBinPath(current: unknown, name: string, binPath: string | undefined): ProfileOverrides {
  const base = overridesOf(current);
  const entry = { ...(base[name] ?? {}) };
  if (binPath === undefined) delete entry.binPath;
  else entry.binPath = binPath;
  const next: ProfileOverrides = { ...base, [name]: entry };
  if (Object.keys(entry).length === 0) delete next[name];
  return next;
}

export type BinPathCheck = { ok: true; value: string } | { ok: false; reason: 'empty' | 'tilde' | 'relative' };

/** 手填的可执行文件：绝对路径，或不带路径的命令名（按 PATH 找）；`~` 与相对路径不收（后端不展开、不知道相对谁）。 */
export function checkBinPath(raw: string): BinPathCheck {
  const value = raw.trim();
  if (value === '') return { ok: false, reason: 'empty' };
  if (value.startsWith('~')) return { ok: false, reason: 'tilde' };
  const absolute = value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  if (!absolute && /[\\/]/.test(value)) return { ok: false, reason: 'relative' };
  return { ok: true, value };
}

/** 能指定可执行文件的档位：自己起二进制的（claude / codex 默认经 npx 适配器启动，binPath 不参与）。 */
export function binPathEditable(agent: AgentCliStatus): boolean {
  return !agent.viaNpx;
}

/** 适配器（claude / codex 经 npx 的 ACP 适配器）状态的一句话；不走适配器的档位返回 undefined。 */
export function adapterLine(agent: AgentCliStatus, words: SettingsText['agents']): { text: string; tone: 'ok' | 'warn' | 'error' | 'busy' } | undefined {
  const adapter = agent.adapter;
  if (!agent.viaNpx || adapter === undefined) return undefined;
  const warmup = adapter.warmup;
  if (warmup?.state === 'running') {
    return { tone: 'busy', text: warmup.phase === 'downloading' ? words.warming(warmup.percent ?? 0) : words.warmingOther };
  }
  if (warmup?.state === 'failed') return { tone: 'error', text: `${words.warmupFailed}：${warmup.message ?? warmup.detail ?? ''}`.replace(/：$/, '') };
  if (adapter.cached) return { tone: 'ok', text: words.adapterCached(adapter.version) };
  if (adapter.problem !== undefined) return { tone: 'warn', text: words.adapterProblem(adapter.problem) };
  return { tone: 'warn', text: words.adapterMissing(adapter.downloadMb) };
}

export function anyWarmupRunning(rows: readonly AgentCliStatus[] | undefined): boolean {
  return (rows ?? []).some((row) => row.adapter?.warmup?.state === 'running');
}

/** coding 前台的权限档（与 CODING_PERMISSION_TIERS 同序：从问得最多到最少）。 */
export const CODING_TIER_ORDER = ['cautious', 'standard', 'auto', 'hands-off'] as const;
export type CodingTier = (typeof CODING_TIER_ORDER)[number];

export function codingTierOptions(words: SettingsText['approval']['tiers']): Array<{ value: CodingTier; label: string; detail: string }> {
  return CODING_TIER_ORDER.map((value) => ({ value, ...words[value] }));
}
