/**
 * 按工具名判定风险档（原生驱动的 classifyRisk、ACP 代理不报 kind 时的兜底共用）。
 * 名字必须**整串**命中已知工具名才算（命令原文、未知工具一律 undefined → 由调用方按 unknown 处理）。
 */
import type { AgentPermissionAsk } from './types';

export const READ_TOOLS = new Set(['read', 'glob', 'grep', 'ls', 'list', 'list_dir', 'read_file', 'notebookread', 'todowrite', 'todo_write', 'task', 'agent', 'skill', 'exitplanmode', 'enterplanmode']);
export const WRITE_TOOLS = new Set(['edit', 'multiedit', 'write', 'notebookedit', 'write_file', 'search_replace', 'apply_patch', 'patch']);
export const EXEC_TOOLS = new Set(['bash', 'bashoutput', 'killshell', 'killbash', 'powershell', 'shell', 'run_terminal_command', 'terminal', 'exec', 'execute']);
export const NETWORK_TOOLS = new Set(['webfetch', 'websearch', 'web_fetch', 'web_search', 'fetch']);

/** 工具名 → 初判风险（未知名字 undefined）。 */
export function riskOfToolName(name: string | null | undefined): Exclude<AgentPermissionAsk['risk'], 'config' | 'unknown'> | undefined {
  if (typeof name !== 'string') return undefined;
  const key = name.trim().toLowerCase();
  if (EXEC_TOOLS.has(key)) return 'exec';
  if (NETWORK_TOOLS.has(key)) return 'network';
  if (WRITE_TOOLS.has(key)) return 'write';
  if (READ_TOOLS.has(key)) return 'read';
  return undefined;
}
