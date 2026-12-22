/**
 * 评测 / 运行档位（eval profile）：一条回路「以什么身份被评测」。
 *
 * 2026-10-13 用户拍板：
 * - `full`：全量 Agent（前台 + 后台委派 + 标准前台工具面），与浏览器日常会话同口径；
 * - `frontend-only`：完全屏蔽后台——只靠前台模型能力：工具面只留**纯本地工具**（不经后台 LLM、不经后台执行器），
 *   提示词去掉委派契约 / 进度纪律，后台委派在该回路硬拒；可按配置**选配后台工具给前台直调**（`frontendTools`，
 *   直接走 brain.executeTool(surface=frontend)，不经后台 LLM）；
 * - `duplex-only`：纯双工（fc=false），没有任何工具面，等价于「裸模型 + CPM-o Desktop 音频链」基线。
 *
 * 档位由请求方选择（eval-bridge CLI `--profile` / 环境变量 / 评测前门路径前缀 `/eval/<profile>/…`），
 * 配置里定义每个档位的内容（namespace `interaction`，键 `profiles`）；本文件只放类型、默认档位与纯函数解析，
 * 不依赖 Cordis，供 interaction-bridge（语义落实）与 eval-bridge / 评测前门（选择与留痕）两侧共用。
 */

import { DEFAULT_DUPLEX_ONLY_TASK_PROMPT, DEFAULT_FRONTEND_ONLY_TASK_PROMPT } from './prompts';

/** Agent 运行模式。 */
export type AgentMode = 'full' | 'frontend-only' | 'duplex-only';

export const AGENT_MODES: readonly AgentMode[] = ['full', 'frontend-only', 'duplex-only'];

/** 一个已解析的档位。 */
export interface EvalProfile {
  /** 档位名（请求方据此选择；默认档位名见 DEFAULT_EVAL_PROFILE_NAMES）。 */
  name: string;
  mode: AgentMode;
  /**
   * 额外暴露给前台直调的工具名（只在 frontend-only 下有意义；full 模式沿用标准前台工具面与 o5-adapter 的逐工具开关）。
   * 名字取自 brain 工具表（内建 / MCP / 热注册均可）；执行走 brain.executeTool(surface='frontend')，不经后台 LLM。
   */
  frontendTools: string[];
  /** 可选：顶替本回路的语音模型任务提示词模板（与 DuplexOptions.taskPrompt 同义；请求方给的优先）。 */
  taskPrompt?: string;
  /** 说明（设置页 / hello 留痕用）。 */
  description?: string;
}

/** 配置里一条档位的写法（`interaction.profiles` 数组元素）。 */
export interface EvalProfileSpec {
  name: string;
  mode: AgentMode;
  frontendTools?: string[];
  taskPrompt?: string;
  description?: string;
}

/**
 * 纯本地工具：不经后台 LLM、不经后台执行器、不出网——frontend-only 的默认工具面。
 * （show_card 只保留自产卡片形态；`{tool_call_id}` 形态依赖后台产出的内容块，frontend-only 下不会出现。）
 */
export const PURE_LOCAL_FOREGROUND_TOOLS: readonly string[] = ['calculate', 'get_current_time', 'show_card'];

export const DEFAULT_EVAL_PROFILE_NAMES = {
  full: 'full',
  frontendOnly: 'frontend-only',
  duplexOnly: 'duplex-only',
} as const;

/** 内置默认档位（配置里同名条目覆盖它们；删不掉——请求方总能选到这三个名字）。 */
export const DEFAULT_EVAL_PROFILES: readonly EvalProfile[] = [
  { name: DEFAULT_EVAL_PROFILE_NAMES.full, mode: 'full', frontendTools: [], description: '全量 Agent：前台 + 后台委派 + 标准前台工具面' },
  {
    name: DEFAULT_EVAL_PROFILE_NAMES.frontendOnly,
    mode: 'frontend-only',
    frontendTools: [],
    // 自带不提后台的任务提示词（配置 interaction.taskPrompt 的默认值是「秘书 + 后台管家」口径，屏蔽后台时会误导模型去委派）；
    // 配置里同名条目不写 taskPrompt 即回落到 interaction.taskPrompt
    taskPrompt: DEFAULT_FRONTEND_ONLY_TASK_PROMPT,
    description: '只靠前台模型：工具面只留纯本地工具，后台委派硬拒；可在配置里选配后台工具给前台直调',
  },
  {
    name: DEFAULT_EVAL_PROFILE_NAMES.duplexOnly,
    mode: 'duplex-only',
    frontendTools: [],
    taskPrompt: DEFAULT_DUPLEX_ONLY_TASK_PROMPT,
    description: '纯双工（fc=false）：无工具面，裸模型 + CPM-o Desktop 音频链基线',
  },
];

/** 档位名合法性（路径段 / CLI 参数 / 配置键共用）：小写字母、数字、`-`、`_`、`.`，1–64 字符。 */
export const EVAL_PROFILE_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export function isValidEvalProfileName(name: string): boolean {
  return EVAL_PROFILE_NAME_PATTERN.test(name);
}

/**
 * 合并默认档位与配置档位（同名以配置为准；配置里非法的条目跳过）。
 * 结果顺序：三个默认档位在前（可能已被覆盖），其余按配置顺序。
 */
export function mergeEvalProfiles(specs: readonly EvalProfileSpec[] | undefined): EvalProfile[] {
  const byName = new Map<string, EvalProfile>();
  for (const profile of DEFAULT_EVAL_PROFILES) byName.set(profile.name, { ...profile, frontendTools: [...profile.frontendTools] });
  for (const spec of specs ?? []) {
    if (typeof spec?.name !== 'string' || !isValidEvalProfileName(spec.name)) continue;
    if (!AGENT_MODES.includes(spec.mode)) continue;
    const frontendTools = Array.isArray(spec.frontendTools)
      ? [...new Set(spec.frontendTools.filter((tool): tool is string => typeof tool === 'string' && tool.trim() !== '').map((tool) => tool.trim()))]
      : [];
    byName.set(spec.name, {
      name: spec.name,
      mode: spec.mode,
      frontendTools,
      ...(typeof spec.taskPrompt === 'string' && spec.taskPrompt.trim() !== '' ? { taskPrompt: spec.taskPrompt } : {}),
      ...(typeof spec.description === 'string' && spec.description.trim() !== '' ? { description: spec.description } : {}),
    });
  }
  return [...byName.values()];
}

/**
 * 按名解析档位：name 缺省 / 空 = `full`；找不到返回 undefined（调用方决定是报错还是回落 full——
 * 评测口径下**必须报错**，不能静默换档位，否则报告会把两种对象混在一起）。
 */
export function resolveEvalProfile(profiles: readonly EvalProfile[], name: string | undefined): EvalProfile | undefined {
  const wanted = name === undefined || name.trim() === '' ? DEFAULT_EVAL_PROFILE_NAMES.full : name.trim();
  return profiles.find((profile) => profile.name === wanted);
}
