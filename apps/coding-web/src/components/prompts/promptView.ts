/**
 * 授权卡的展示拆解（纯函数）：把服务端的 toolName / action 拆成「谁（agent）· 要做哪类事 · 具体内容」。
 * - 子智能体审批：toolName = run_agent:<档位>:<工具>，action = 「执行 <toolName>：<参数摘要>」——
 *   卡片不露内部名，参数摘要去掉 command= / file_path= 这类键名，命令用等宽块显示。
 * - 其它工具（brain 自己的高风险工具）：没有 agent，正文就是 action 原样。
 */
import type { UserPrompt } from '../../store/prompts';

export type PromptActionKind = 'exec' | 'write' | 'read' | 'network' | 'delegate' | 'other';

export interface AuthorizeView {
  /** 子智能体档位（claude / codex…）；不是子智能体审批时为空。 */
  profile?: string;
  /** 工具原名（Bash / Edit…）。 */
  tool?: string;
  kind: PromptActionKind;
  /** 具体内容：命令 / 文件路径 / 网址 / 参数摘要。 */
  body: string;
  /** body 是命令（等宽块，前面画 $）。 */
  isCommand: boolean;
}

const EXEC = new Set(['bash', 'bashoutput', 'killshell', 'killbash', 'powershell', 'shell', 'run_terminal_command', 'terminal', 'exec', 'execute']);
const WRITE = new Set(['edit', 'multiedit', 'write', 'notebookedit', 'write_file', 'search_replace', 'apply_patch', 'patch', 'delete_file']);
const READ = new Set(['read', 'glob', 'grep', 'ls', 'list', 'list_dir', 'read_file', 'notebookread']);
const NETWORK = new Set(['webfetch', 'websearch', 'web_fetch', 'web_search', 'fetch']);

function kindOfTool(tool: string): PromptActionKind {
  const key = tool.trim().toLowerCase();
  if (EXEC.has(key)) return 'exec';
  if (WRITE.has(key)) return 'write';
  if (READ.has(key)) return 'read';
  if (NETWORK.has(key)) return 'network';
  return 'other';
}

/** 参数摘要开头的「键=」去掉（command=… / file_path=… / url=…）；多个键值的保持原样。 */
function stripKey(summary: string): string {
  const match = /^([a-z_]+)=([\s\S]*)$/i.exec(summary);
  if (match === null) return summary;
  const rest = match[2]!;
  // 「a=1，b=2」这种多键摘要不拆（拆了反而丢信息）
  return /，[a-z_]+=/i.test(rest) ? summary : rest;
}

export function authorizeView(prompt: Extract<UserPrompt, { kind: 'authorize' }>): AuthorizeView {
  const sub = /^run_agent:([^:]+):(.+)$/.exec(prompt.toolName);
  const prefix = `执行 ${prompt.toolName}：`;
  const raw = prompt.action.startsWith(prefix) ? prompt.action.slice(prefix.length) : prompt.action === `执行 ${prompt.toolName}` ? '' : prompt.action;
  if (sub !== null) {
    const tool = sub[2]!;
    const kind = kindOfTool(tool);
    const body = stripKey(raw.trim());
    return { profile: sub[1]!, tool, kind, body, isCommand: kind === 'exec' };
  }
  if (prompt.toolName === 'run_agent') return { kind: 'delegate', body: prompt.action, isCommand: false };
  return { tool: prompt.toolName, kind: kindOfTool(prompt.toolName), body: raw.trim() !== '' ? raw.trim() : prompt.action, isCommand: prompt.toolName === 'shell' };
}

/** 提问卡的问题去掉「【子 Agent xxx】」来源前缀，并认出档位。 */
export function questionView(question: string): { profile?: string; text: string } {
  const match = /^【子 Agent ([^】]+)】\s*([\s\S]*)$/.exec(question);
  return match !== null ? { profile: match[1]!, text: match[2]! } : { text: question };
}
