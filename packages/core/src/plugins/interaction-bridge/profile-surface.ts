/**
 * 评测 / 运行档位在回路上的落实（纯函数部分）：工具面裁剪、frontendTools 直调名单、后台硬拒的回填字面量。
 *
 * 2026-10-13 用户拍板的语义（eval-profiles.ts 顶部有全文）：
 * - frontend-only 的工具面只留**纯本地工具**（PURE_LOCAL_FOREGROUND_TOOLS），外加配置里**选配给前台直调**的后台工具
 *   （`profile.frontendTools`：名字取自 brain 工具表，执行走 brain.executeTool(surface=frontend)，不经后台 LLM）；
 * - frontendTools 在任何 mode 下都生效（full 也可追加），frontend-only 只是基线更小；
 * - 屏蔽后台是一把总闸：不在工具面的调用（含幻觉出来的 delegate_task）一律回填 backend_disabled，每个 tool_call_id 恰好闭合一次。
 *
 * 本文件不依赖 Cordis：工具定义的来源（标准前台工具面 / brain 工具表）由调用方以函数注入，便于单测。
 */
import type { ToolDefinition } from '@cpmo/protocol';
import { PURE_LOCAL_FOREGROUND_TOOLS, type EvalProfile } from './eval-profiles';

/** 后台硬拒的原因字面量（回填 JSON / 指标 payload / wire 台账共用）。 */
export const BACKEND_DISABLED_REASON = 'backend_disabled';

/** 不在本回路工具面的前台调用的回填正文（frontend-only / duplex-only 下；full 模式保持原行为）。 */
export const BACKEND_DISABLED_BACKFILL = JSON.stringify({ status: 'unavailable', reason: BACKEND_DISABLED_REASON });

/** 直调工具结果被截断、完整内容已另行上屏时贴在回填尾部的说明。 */
export const DIRECT_TOOL_SHOWN_NOTE = '（完整内容已在屏幕上）';

/** frontend-only 下 show_card 的提示：只保留自产卡片形态（`{tool_call_id}` 形态依赖后台产出的内容块，这里不会出现）。 */
export const LOCAL_SHOW_CARD_HINT = '要展示轻量结构化结果时直接用 show_card；一次回答最多一张，并用一句话口述结论。';

/** 该档位是否屏蔽后台（frontend-only / duplex-only 都是；full 不是）。 */
export function backendDisabled(profile: EvalProfile): boolean {
  return profile.mode !== 'full';
}

export interface ProfileSurfaceInput {
  profile: EvalProfile;
  /**
   * 候选工具定义：标准前台工具面（FOREGROUND_TOOLS + 动态前台工具）∪ frontendTools 对应的 brain 工具定义，
   * **已经过** o5-adapter 的逐工具开关（enabledToolDefinitions）——档位裁剪与开关取交集。
   */
  enabled: ToolDefinition[];
  /** 标准前台工具名全集（未过开关）：这些名字在 bridge 里各有专用执行分支，不走 frontendTools 直调。 */
  standardNames: ReadonlySet<string>;
  /** frontendTools 里在 brain 工具表解析成功的名字（未解析到的由调用方 warn 一次并跳过）。 */
  resolvedFrontendTools: ReadonlySet<string>;
}

export interface ProfileSurface {
  /** 本回路 init 实际下发的工具定义（顺序沿用候选顺序）。 */
  toolDefinitions: ToolDefinition[];
  /** 命中 frontendTools、不属于标准前台工具面、要走 brain.executeTool 直调的名字。 */
  directTools: string[];
}

/**
 * 按档位裁剪工具面：
 * - duplex-only：空（fc=false，没有任何工具面）；
 * - frontend-only：纯本地工具 ∪ 解析成功的 frontendTools；
 * - full：候选全量。
 * directTools 在任何 mode 下都是「解析成功且不是标准前台工具」的名字（标准工具沿用各自分支）。
 */
export function resolveProfileSurface(input: ProfileSurfaceInput): ProfileSurface {
  const { profile, enabled, standardNames, resolvedFrontendTools } = input;
  if (profile.mode === 'duplex-only') return { toolDefinitions: [], directTools: [] };
  const toolDefinitions =
    profile.mode === 'frontend-only'
      ? enabled.filter((tool) => {
          const name = tool.function.name;
          return PURE_LOCAL_FOREGROUND_TOOLS.includes(name) || resolvedFrontendTools.has(name);
        })
      : enabled;
  const present = new Set(toolDefinitions.map((tool) => tool.function.name));
  const directTools = profile.frontendTools.filter(
    (name) => resolvedFrontendTools.has(name) && !standardNames.has(name) && present.has(name),
  );
  return { toolDefinitions, directTools };
}

/**
 * 把 frontendTools 解析成 brain 工具定义：标准前台工具同名的以标准定义为准（description 覆盖等照旧生效，不重复追加）；
 * 其余取 brain 工具表的定义；表里没有的进 missing。
 */
export function resolveFrontendToolDefinitions(
  profile: EvalProfile,
  standardNames: ReadonlySet<string>,
  brainDefinition: (name: string) => ToolDefinition | undefined,
): { appended: ToolDefinition[]; resolved: Set<string>; missing: string[] } {
  const appended: ToolDefinition[] = [];
  const resolved = new Set<string>();
  const missing: string[] = [];
  for (const name of profile.frontendTools) {
    const definition = brainDefinition(name);
    if (definition === undefined) {
      missing.push(name);
      continue;
    }
    resolved.add(name);
    if (!standardNames.has(name)) appended.push(definition);
  }
  return { appended, resolved, missing };
}

/** 解析 tool_call 参数（空串 / 坏 JSON 一律当 {}，与 web_search / 动态工具分支同口径）。 */
export function parseDirectToolArgs(argsRaw: string): unknown {
  try {
    return argsRaw.trim() === '' ? {} : (JSON.parse(argsRaw) as unknown);
  } catch {
    return {};
  }
}

/**
 * 直调工具结果 → 回填正文：有口播句用口播句，否则序列化结果（去掉不该回填的 fullText / card）；
 * 口播句被执行器截断且完整内容已上屏时补尾注。
 */
export function directToolBackfillText(
  result: { spoken: string; artifactRef?: string; contentBlockId?: string; fullText?: string },
  shownOnScreen: boolean,
): string {
  const spoken = result.spoken.trim();
  const base =
    spoken !== ''
      ? spoken
      : JSON.stringify({
          status: 'ok',
          ...(result.artifactRef !== undefined ? { artifact_ref: result.artifactRef } : {}),
          ...(result.contentBlockId !== undefined ? { content_block_id: result.contentBlockId } : {}),
        });
  const truncated = typeof result.fullText === 'string' && result.fullText.trim().length > spoken.length;
  return shownOnScreen && truncated ? `${base}${DIRECT_TOOL_SHOWN_NOTE}` : base;
}
