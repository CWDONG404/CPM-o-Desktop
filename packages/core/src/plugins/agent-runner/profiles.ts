/**
 * 子智能体档位：代码内置六档（claude / codex / grok / opencode / openhands / dsh）+ 用户配置按名覆盖的运行时合并
 * （不做 DB 迁移：旧库里的 profiles 只当「覆盖项」，新内置 CLI 自动出现）；旧档缺 driver 时按档位名 / 二进制名推断。
 * 另含权限策略映射（用户权限档位 → 子智能体策略）与运行模式判定（按驱动能力选 interactive / acp / headless）。
 */
import path from 'node:path';
import { z } from 'zod';
import { AGENT_RUNNER_DEFAULT_TIMEOUT_MS } from '../../constants';
import { isAcpAgentProfile } from './bridge/acp-commands';
import { AGENT_DRIVERS, AGENT_DRIVER_IDS, AGENT_MODES, BUILTIN_CLI_DRIVERS, type AgentDriverId, type AgentMode } from './drivers';
import { OPENHANDS_HEADLESS_POLICY_ERROR } from './drivers/openhands';
import type { AgentPermissionPolicy } from './types';

export const AGENT_PROFILE_PERMISSIONS = ['inherit', 'ask-all', 'workspace-auto', 'auto-all'] as const;
export type AgentProfilePermission = (typeof AGENT_PROFILE_PERMISSIONS)[number];

/** 用户配置里的一档（按名覆盖内置档位或新增自定义档位；字段全可选，缺的取内置值 / 默认值）。 */
export const agentProfileSchema = z.object({
  /** 驱动（claude / codex / grok / opencode / openhands / dsh / generic）；缺省按档位名 / 二进制名推断。 */
  driver: z.enum(AGENT_DRIVER_IDS).optional(),
  /** CLI 可执行文件（PATH 内命令名或绝对路径）。 */
  binPath: z.string().min(1).optional(),
  /** 追加参数（接在驱动标准参数之后）。 */
  extraArgs: z.array(z.string()).optional(),
  timeoutMs: z.number().int().min(1).optional(),
  enabled: z.boolean().optional(),
  /** 运行模式；缺省一律 acp（六个内置 CLI 都走 ACP）。claude 可切 interactive、codex 可切 headless（备选：原生适配）。 */
  mode: z.enum(AGENT_MODES).optional(),
  /** 模型（各 CLI 的 --model / -m；openhands 写 LLM_MODEL；dsh 写「provider/model」）。 */
  model: z.string().min(1).optional(),
  /** 显式环境变量（如 ANTHROPIC_BASE_URL / OPENAI_API_KEY / LLM_API_KEY；值一律按密钥脱敏）。 */
  env: z.record(z.string()).optional(),
  /** 权限策略；inherit（缺省）= 跟随用户权限档位。 */
  permission: z.enum(AGENT_PROFILE_PERMISSIONS).optional(),
});
export type AgentProfile = z.infer<typeof agentProfileSchema>;

/** 合并后的生效档位。 */
export interface ResolvedAgentProfile {
  name: string;
  driver: AgentDriverId;
  binPath: string;
  extraArgs: string[];
  timeoutMs: number;
  enabled: boolean;
  /** 显式指定的模式（undefined = 按能力判定）。 */
  mode?: AgentMode;
  model?: string;
  env: Record<string, string>;
  permission: AgentProfilePermission;
  /** 是否内置档位。 */
  builtin: boolean;
}

/** 内置六档：claude 默认启用，其余默认关（装好 CLI 后在设置页打开）。 */
export const BUILTIN_AGENT_PROFILES: Readonly<Record<string, Required<Pick<AgentProfile, 'driver' | 'binPath' | 'extraArgs' | 'timeoutMs' | 'enabled'>>>> =
  Object.fromEntries(
    BUILTIN_CLI_DRIVERS.map((id) => [
      id,
      { driver: id, binPath: AGENT_DRIVERS[id].defaultBin, extraArgs: [], timeoutMs: AGENT_RUNNER_DEFAULT_TIMEOUT_MS, enabled: id === 'claude' },
    ]),
  );

/** 档位名 / 二进制名 → 驱动（推断不出 = generic）。 */
export function inferAgentDriver(name: string, binPath: string | undefined): AgentDriverId {
  if (Object.prototype.hasOwnProperty.call(BUILTIN_AGENT_PROFILES, name)) return BUILTIN_AGENT_PROFILES[name]!.driver;
  const base = binPath !== undefined ? path.basename(binPath).replace(/\.(exe|cmd|js|mjs)$/i, '') : '';
  return (BUILTIN_CLI_DRIVERS as readonly string[]).includes(base) ? (base as AgentDriverId) : 'generic';
}

/** 去掉 undefined 字段（让「按名覆盖」只覆盖用户真写了的字段）。 */
function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** 内置档位 + 用户覆盖 → 生效档位表（内置在前，自定义按配置顺序在后）。 */
export function effectiveAgentProfiles(overrides: Readonly<Record<string, AgentProfile>> = {}): ResolvedAgentProfile[] {
  const names = [...Object.keys(BUILTIN_AGENT_PROFILES), ...Object.keys(overrides).filter((name) => !(name in BUILTIN_AGENT_PROFILES))];
  return names.map((name) => {
    const builtin = BUILTIN_AGENT_PROFILES[name];
    const override = defined(overrides[name] ?? {});
    const driver = override.driver ?? builtin?.driver ?? inferAgentDriver(name, override.binPath);
    const merged = { ...(builtin ?? {}), ...override };
    return {
      name,
      driver,
      binPath: merged.binPath ?? AGENT_DRIVERS[driver].defaultBin,
      extraArgs: [...(merged.extraArgs ?? [])],
      timeoutMs: merged.timeoutMs ?? AGENT_RUNNER_DEFAULT_TIMEOUT_MS,
      // 自定义档位写进配置即视为要用（缺省启用）；内置档位按内置默认
      enabled: merged.enabled ?? true,
      ...(merged.mode !== undefined ? { mode: merged.mode } : {}),
      ...(merged.model !== undefined ? { model: merged.model } : {}),
      env: { ...(merged.env ?? {}) },
      permission: merged.permission ?? 'inherit',
      builtin: builtin !== undefined,
    };
  });
}

export function findAgentProfile(overrides: Readonly<Record<string, AgentProfile>>, name: string): ResolvedAgentProfile | undefined {
  return effectiveAgentProfiles(overrides).find((profile) => profile.name === name);
}

// ─── 权限策略 ─────────────────────────────────────────────

/** 用户权限档位 → 子智能体策略：cautious→ask-all、standard→workspace-auto、auto→smart-auto（coding 前台）、hands-off→auto-all。 */
export function policyForTier(tier: string | undefined): AgentPermissionPolicy {
  switch (tier) {
    case 'cautious':
      return 'ask-all';
    case 'auto':
      return 'smart-auto';
    case 'hands-off':
      return 'auto-all';
    default:
      return 'workspace-auto';
  }
}

/** 档位 permission 显式指定时覆盖用户档位。 */
export function resolveAgentPolicy(profile: Pick<ResolvedAgentProfile, 'permission'>, tier: string | undefined): AgentPermissionPolicy {
  return profile.permission !== 'inherit' ? profile.permission : policyForTier(tier);
}

export const POLICY_LABELS: Readonly<Record<AgentPermissionPolicy, string>> = {
  'ask-all': '谨慎（每个权限请求都问你）',
  'workspace-auto': '标准（工作区内读写自动放行，执行命令 / 联网 / 越出工作区问你）',
  'smart-auto': '自动（日常读写 / 命令 / 联网自动放行，删除、push、越出工作区、改配置等高风险操作问你）',
  'auto-all': '放手（全部自动放行）',
};

// ─── 运行模式判定 ─────────────────────────────────────────

export interface AgentModeResolution {
  mode: AgentMode;
  /** 模式回退等说明（进 run_agent 结果）。 */
  notes: string[];
  /** 默认安全：该模式无法守住当前策略时拒绝运行的原因。 */
  refuse?: string;
}

/** 该驱动能否走 ACP（桥接层启动命令表里有它）。 */
export function acpSupported(driver: AgentDriverId): boolean {
  return driver !== 'generic' && isAcpAgentProfile(driver) && AGENT_DRIVERS[driver].modes.acp !== undefined;
}

/**
 * 运行模式：档位显式 mode 优先（不支持则回退并注明）；没写 mode 的跟随驱动默认模式——六个内置 CLI 都是 acp
 * （generic 只有 headless）。原生适配（claude 的 interactive、codex 的 headless 等）只在档位显式写 mode 时启用，
 * 已保存过 mode 的档位保持原值。OpenHands headless 强制自动批准，只在放手档允许。
 */
export function resolveAgentMode(profile: Pick<ResolvedAgentProfile, 'driver' | 'mode'>, policy: AgentPermissionPolicy): AgentModeResolution {
  const driver = AGENT_DRIVERS[profile.driver];
  const notes: string[] = [];
  let mode: AgentMode = profile.mode ?? driver.defaultMode;
  if (driver.modes[mode] === undefined || (mode === 'acp' && !acpSupported(profile.driver))) {
    notes.push(`${driver.label} 不支持 ${mode} 模式，已改用 ${driver.fallbackMode}。`);
    mode = driver.fallbackMode;
  }
  const resolution: AgentModeResolution = { mode, notes };
  if (profile.driver === 'openhands' && mode === 'headless' && policy !== 'auto-all') resolution.refuse = OPENHANDS_HEADLESS_POLICY_ERROR;
  return resolution;
}
