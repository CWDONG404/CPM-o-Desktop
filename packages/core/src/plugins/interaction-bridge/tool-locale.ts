/**
 * 前台工具描述按提示词语种本地化（固定段的一部分：工具描述跟着会话语种的 base 走，不开放按语种编辑——
 * 要改某个工具的模型可见描述用 tools.descriptionOverrides，它在本地化之后套、仍然优先）。
 *
 * 只换 description 字符串，结构（参数 / 分支 / strict / required）一字不动；路径表里没有的工具（动态扩展工具、
 * 档位 frontendTools 搬来的任务模型工具）原样返回。base='zh-CN' 返回原数组本身（中文输出与改动前逐字节一致）。
 */
import type { PromptLanguageBase, ToolDefinition } from '@cpmo/protocol';
import { TOOL_DESCRIPTIONS_EN } from './tool-locale-en';

/** 各 base 的「工具名 → JSON 路径 → description」表（中文即定义本身，不需要表）。 */
export const TOOL_DESCRIPTION_TABLES: Readonly<Record<Exclude<PromptLanguageBase, 'zh-CN'>, typeof TOOL_DESCRIPTIONS_EN>> = {
  en: TOOL_DESCRIPTIONS_EN,
};

type JsonNode = Record<string, unknown> | unknown[];

function isContainer(value: unknown): value is JsonNode {
  return typeof value === 'object' && value !== null;
}

/** 按点分路径取节点（数组下标也是一段）；路径不存在返回 undefined。 */
export function nodeAtPath(root: unknown, path: string): unknown {
  let node: unknown = root;
  for (const segment of path.split('.')) {
    if (!isContainer(node)) return undefined;
    node = (node as Record<string, unknown>)[segment];
  }
  return node;
}

/**
 * 把 path 指向的 description 换成 text（path 以 description 结尾指工具本身；否则指某个子 schema 的 description）。
 * 路径不存在、或那里原本没有 description 字段：不动（结构以中文定义为准，绝不凭空加字段）。
 */
function replaceDescription(fn: Record<string, unknown>, path: string, text: string): void {
  const holder = path === 'description' ? fn : nodeAtPath(fn, path);
  if (!isContainer(holder) || Array.isArray(holder)) return;
  const record = holder as Record<string, unknown>;
  if (typeof record.description !== 'string') return;
  record.description = text;
}

/** 前台工具定义按 base 本地化（深拷贝后替换；中文原样返回同一引用）。 */
export function localizeForegroundTools(tools: ToolDefinition[], base: PromptLanguageBase): ToolDefinition[] {
  if (base === 'zh-CN') return tools;
  const table = TOOL_DESCRIPTION_TABLES[base];
  return tools.map((tool) => {
    const descriptions = table[tool.function.name];
    if (descriptions === undefined) return tool;
    const copy = structuredClone(tool) as ToolDefinition;
    const fn = copy.function as unknown as Record<string, unknown>;
    for (const [path, text] of Object.entries(descriptions)) replaceDescription(fn, path, text);
    return copy;
  });
}
