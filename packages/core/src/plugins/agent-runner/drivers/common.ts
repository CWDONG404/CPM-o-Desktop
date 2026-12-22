/**
 * 驱动公共件：JSON 行解析、宽松取值、文本截断、风险判定（路径收集 / 越界 / 配置路径）、headless 行解析会话的构造器。
 */
import { collectTargetsFromText, collectTargets, insideDir, isAgentConfigPath, type CollectedTargets } from '../path-safety';
import { riskOfToolName } from '../tool-risk';
import type { AgentPermissionAsk } from '../types';
import type { AgentLaunchSpec, AgentSession, AgentSessionIO } from './types';

/** 驱动拒绝启动（参数无法安全构造，如任务正文超过命令行参数上限）：runner 折叠成清晰的失败结果，不起进程。 */
export class AgentLaunchError extends Error {
  override name = 'AgentLaunchError';
}

/** 事件里携带的工具参数 / 输出摘要上限（完整内容在运行日志里）。 */
export const EVENT_SNIPPET_CHARS = 2_000;

export type Json = Record<string, unknown>;

/** 一行 → JSON 对象（非对象 / 非 JSON 返回 undefined）。 */
export function parseJsonLine(line: string): Json | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function obj(value: unknown): Json | undefined {
  return isObject(value) ? value : undefined;
}

export function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** 截断到 max 个字符（超长附省略号）。 */
export function clip(text: string, max = EVENT_SNIPPET_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** 任意值 → 有界字符串（工具参数 / 输出摘要）。 */
export function snippet(value: unknown, max = EVENT_SNIPPET_CHARS): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return clip(value, max);
  try {
    return clip(JSON.stringify(value), max);
  } catch {
    return clip(String(value), max);
  }
}

/** Messages 风格 content（字符串或 [{type:'text',text}] 数组）→ 纯文本。 */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  return arr(content)
    .map((block) => (isObject(block) ? (str(block.text) ?? '') : ''))
    .filter((text) => text !== '')
    .join('\n');
}

export { collectTargets, collectTargetsFromText, insideDir, type CollectedTargets } from '../path-safety';


/** 兼容旧调用：只要路径列表。 */
export function collectPaths(input: string): string[] {
  return collectTargetsFromText(input).paths;
}

/**
 * 工具调用风险判定（workspace-auto 策略据此决定是否打扰用户）：
 * 读 / 写落在工作区内 → read / write；越出工作区（字面或经符号链接）的读写、未知工具（含第三方 MCP 工具）→ unknown；
 * 写到会被自动加载 / 执行的配置路径（.claude/、.git/、opencode.json …）→ config；命令执行 → exec；联网 → network。
 */
export function classifyRisk(tool: string, input: Json | undefined, cwd: string): AgentPermissionAsk['risk'] {
  const named = riskOfToolName(tool);
  if (named === undefined) return 'unknown';
  if (named === 'exec' || named === 'network') return named;
  return escalateRisk(named, '', cwd, collectTargets(input ?? {}));
}

/**
 * 审批前的二次判定（与驱动 / 桥接层的初判叠加）：判成 read / write 的请求，只要有一个路径越出工作目录就升为 unknown；
 * 写入配置路径升为 config；写类请求找不到目标路径（或没收全）也升为 unknown——不知道写哪儿就问。
 * ACP 的 tool kind 只说「编辑 / 读取」不说在哪，这一步补上「越出工作区要问你」。targets 缺省时从 input 原文解析。
 */
export function escalateRisk(
  risk: AgentPermissionAsk['risk'],
  input: string,
  cwd: string,
  targets: CollectedTargets = collectTargetsFromText(input),
): AgentPermissionAsk['risk'] {
  if (risk !== 'read' && risk !== 'write') return risk;
  if (targets.paths.some((target) => !insideDir(target, cwd))) return 'unknown';
  if (risk === 'read') return 'read';
  if (targets.paths.some((target) => isAgentConfigPath(target, cwd))) return 'config';
  return targets.complete && targets.paths.length > 0 ? 'write' : 'unknown';
}

/** 行级 headless 会话：每行 JSON 交给 parse；非 JSON 行交给 onPlain（缺省忽略）。 */
export function lineSession(
  launch: AgentLaunchSpec,
  parse: (json: Json, io: AgentSessionIO) => void,
  hooks: { onPlain?: (line: string, io: AgentSessionIO) => void; finish?: (io: AgentSessionIO) => void } = {},
): AgentSession {
  return {
    launch,
    onStdout(line, io) {
      const json = parseJsonLine(line);
      if (json !== undefined) parse(json, io);
      else if (line.trim() !== '') hooks.onPlain?.(line, io);
    },
    ...(hooks.finish !== undefined ? { finish: hooks.finish } : {}),
  };
}

/** 空的启动规格（各驱动在其上填）。 */
export function baseLaunch(): AgentLaunchSpec {
  return { args: [], payloadArgs: [], env: {}, files: [], stdin: false, notes: [] };
}
