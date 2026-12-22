/**
 * 「添加 / 编辑 MCP 服务」表单的纯函数（不依赖 React，单测直测）：
 * - 名称：校验与 slug 化（与 core mcpServerEntrySchema 同一条正则）；
 * - stdio 参数：多行 = 一行一个参数；单行 = 按 shell 风格拆分（支持单 / 双引号与反斜杠转义）；
 * - 表单 ⇄ McpServerInput：编辑时鉴权头与 env 的值永不回显——留空 = 沿用（authHeader undefined / env 值 null），
 *   「清除」= authHeader ''；切换传输类型时隐藏起来的那一侧密钥一并清掉（不留看不见的旧密钥）。
 */
import type { McpServerInput } from '@cpmo/protocol';
import type { McpServerStatusView } from '../../../types/api';
import { isStdioServer } from '../../../utils/mcpServer';

/** server 名：小写字母开头的 [a-z0-9-]，≤64 字符（进工具名前缀 mcp_<name>_*）。 */
export const MCP_SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/** 环境变量键名（POSIX 口径）。 */
export const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type McpTransport = 'http' | 'stdio';

export interface McpEnvRow {
  key: string;
  /** 编辑已存的键时为空串 = 沿用原值（服务端不回显值）。 */
  value: string;
}

export interface McpFormValues {
  label: string;
  name: string;
  transport: McpTransport;
  url: string;
  /** 鉴权头草稿：新增时空串 = 不设；编辑时空串 = 不变。 */
  authHeader: string;
  /** 编辑时点了「清除」：回退统一 Token（authHeader 发 ''）。 */
  clearAuthHeader: boolean;
  command: string;
  /** 参数原文（多行 = 一行一个；单行 = shell 风格拆分）。 */
  argsText: string;
  env: McpEnvRow[];
}

/** 编辑时用到的原始视图字段（只读名称、哪些密钥已存）。 */
export type McpFormOriginal = Pick<McpServerStatusView, 'name' | 'command' | 'authHeaderSet' | 'envKeys' | 'enabled'>;

export type McpFormField = 'name' | 'url' | 'command' | 'argsText' | 'env';
export type McpFormError =
  | 'nameRequired'
  | 'nameInvalid'
  | 'nameTaken'
  | 'urlRequired'
  | 'urlInvalid'
  | 'commandRequired'
  | 'argsUnterminatedQuote'
  | 'envKeyInvalid'
  | 'envKeyDuplicate';

export type McpFormResult =
  | { ok: true; input: McpServerInput }
  | { ok: false; errors: Partial<Record<McpFormField, McpFormError>> };

export function isValidServerName(name: string): boolean {
  return MCP_SERVER_NAME_PATTERN.test(name);
}

/**
 * 任意字串 → 合法 server 名：去重音、转小写，其它字符（下划线、空格、点…）换成 `-` 并合并；
 * 数字开头补 `mcp-`；截到 64 字符。全是非拉丁字符（如纯中文显示名）时返回空串，由用户自己填。
 */
export function slugifyServerName(raw: string): string {
  const ascii = raw.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let slug = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug === '') return '';
  if (!/^[a-z]/.test(slug)) slug = `mcp-${slug}`;
  return slug.slice(0, 64).replace(/-+$/, '');
}

export type ArgsParseResult = { ok: true; args: string[] } | { ok: false; error: 'argsUnterminatedQuote'; quote: '"' | "'" };

/** 单行按 shell 风格拆分：空白分隔；单引号内原样；双引号内只认 \" 与 \\ 转义；引号外反斜杠转义下一个字符。 */
export function splitShellArgs(line: string): ArgsParseResult {
  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index] as string;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      continue;
    }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && (line[index + 1] === '"' || line[index + 1] === '\\')) current += line[++index];
      else current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inToken = true;
    } else if (char === '\\' && index + 1 < line.length) {
      current += line[++index];
      inToken = true;
    } else if (/\s/.test(char)) {
      if (inToken) args.push(current);
      current = '';
      inToken = false;
    } else {
      current += char;
      inToken = true;
    }
  }
  if (quote !== null) return { ok: false, error: 'argsUnterminatedQuote', quote };
  if (inToken) args.push(current);
  return { ok: true, args };
}

/** 参数原文 → args：含换行 = 一行一个参数（去首尾空白、跳过空行）；单行 = shell 风格拆分。 */
export function parseArgsText(text: string): ArgsParseResult {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '');
  if (lines.length === 0) return { ok: true, args: [] };
  if (lines.length === 1) return splitShellArgs(lines[0] as string);
  return { ok: true, args: lines };
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** 单个参数的 shell 写法（安全字符原样，其它用单引号包起来）。 */
export function shellQuote(arg: string): string {
  if (SHELL_SAFE.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** args → 参数原文（编辑回填用）：短的写成一行 shell 风格，长的一行一个；保证 parseArgsText 能原样还原。 */
export function formatArgs(args: readonly string[]): string {
  const oneLine = args.map(shellQuote).join(' ');
  const perLineSafe = args.length >= 2 && args.every((arg) => arg !== '' && arg === arg.trim() && !/[\r\n]/.test(arg));
  return perLineSafe && oneLine.length > 80 ? args.join('\n') : oneLine;
}

export function emptyMcpForm(): McpFormValues {
  return { label: '', name: '', transport: 'http', url: '', authHeader: '', clearAuthHeader: false, command: '', argsText: '', env: [] };
}

/** 编辑回填：鉴权头与 env 值一律不回显（只带出已存的键名）。 */
export function serverToForm(view: McpServerStatusView): McpFormValues {
  const stdio = isStdioServer(view);
  return {
    label: view.label,
    name: view.name,
    transport: stdio ? 'stdio' : 'http',
    url: stdio ? '' : view.url,
    authHeader: '',
    clearAuthHeader: false,
    command: view.command ?? '',
    argsText: formatArgs(view.args ?? []),
    env: (view.envKeys ?? []).map((key) => ({ key, value: '' })),
  };
}

function validUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** env 行 → 入参：跳过键名为空的行；编辑时已存的键值留空 = null（沿用）。 */
function buildEnv(
  rows: readonly McpEnvRow[],
  storedKeys: ReadonlySet<string>,
): { env: Record<string, string | null>; error?: McpFormError } {
  const env: Record<string, string | null> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (key === '') continue;
    if (!ENV_KEY_PATTERN.test(key)) return { env, error: 'envKeyInvalid' };
    if (Object.hasOwn(env, key)) return { env, error: 'envKeyDuplicate' };
    env[key] = row.value === '' && storedKeys.has(key) ? null : row.value;
  }
  return { env };
}

/**
 * 表单 → McpServerInput。original 缺省 = 新增（POST）；给了 = 编辑（PUT，名称取原值）。
 * existingNames 只在新增时用于查重（编辑不改名）。
 */
export function formToInput(values: McpFormValues, original?: McpFormOriginal, existingNames?: ReadonlySet<string>): McpFormResult {
  const errors: Partial<Record<McpFormField, McpFormError>> = {};
  const name = original?.name ?? values.name.trim();
  if (original === undefined) {
    if (name === '') errors.name = 'nameRequired';
    else if (!isValidServerName(name)) errors.name = 'nameInvalid';
    else if (existingNames?.has(name) === true) errors.name = 'nameTaken';
  }
  const label = values.label.trim() === '' ? name : values.label.trim();
  const input: McpServerInput = { name, label };

  if (values.transport === 'http') {
    const url = values.url.trim();
    if (url === '') errors.url = 'urlRequired';
    else if (!validUrl(url)) errors.url = 'urlInvalid';
    input.url = url;
    const draft = values.authHeader.trim();
    if (values.clearAuthHeader) input.authHeader = '';
    else if (draft !== '') input.authHeader = draft;
    // 原来是 stdio 且配过 env：换成 HTTP 后 env 区块隐藏，旧值一并清掉
    if (original !== undefined && (original.envKeys?.length ?? 0) > 0) input.env = {};
  } else {
    const command = values.command.trim();
    if (command === '') errors.command = 'commandRequired';
    input.command = command;
    const parsed = parseArgsText(values.argsText);
    if (parsed.ok) input.args = parsed.args;
    else errors.argsText = parsed.error;
    const stored = new Set(original?.envKeys ?? []);
    const { env, error } = buildEnv(values.env, stored);
    if (error !== undefined) errors.env = error;
    if (Object.keys(env).length > 0 || stored.size > 0) input.env = env;
    // 原来是 HTTP 且配过独立鉴权头：换成 stdio 后鉴权头无意义，清掉
    if (original?.authHeaderSet === true) input.authHeader = '';
  }

  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, input };
}
