/**
 * 「粘贴 JSON」导入 MCP 服务（纯函数，单测直测）。兼容的写法：
 * - Claude Desktop / Cursor / Windsurf / Cline：`{"mcpServers": {"<name>": {...}}}`；
 * - VS Code：`{"servers": {...}}`（mcp.json）与 settings.json 里的 `{"mcp": {"servers": {...}}}`；
 * - 本项目：数组 `[{name,label,url|command,args}]`，或配置面原样 `{"servers": [...]}`；
 * - 没有外层的单条对象（`{"command": …}` / `{"url": …}`，名称由用户填）、裸的「名称 → 配置」映射、
 *   以及从 README 里只复制了 `"github": {...}` 这样不带外层花括号的片段；
 * - 条目：stdio = command (+ args / env)；HTTP = url（或 serverUrl / httpUrl）或 type ∈ http / streamable-http / sse。
 * 宽容：注释、尾逗号、单引号、未加引号的键名（见 jsonLoose）；不合法的名称自动 slug 化并提示。
 * 两步：parseMcpImport 只管解析与映射；assessImport 结合已有名称 / 用户改名判定「将跳过」等（界面每次编辑都重算）。
 */
import type { McpServerInput } from '@cpmo/protocol';
import { parseLooseJson, type LooseJsonErrorCode } from './jsonLoose';
import { isValidServerName, slugifyServerName, splitShellArgs, type McpTransport } from './mcpForm';

export type McpImportFormat = 'mcpServers' | 'vscode' | 'array' | 'map' | 'single';

/** 导入时的提示（不阻止导入）。 */
export type McpImportWarning =
  | 'renamed'
  | 'sseAsHttp'
  | 'headersIgnored'
  | 'envIgnored'
  | 'cwdIgnored'
  | 'envFileIgnored'
  | 'placeholders'
  | 'disabled';

/** 不能导入的原因。 */
export type McpImportProblem = 'notObject' | 'noTransport' | 'badUrl' | 'nameMissing' | 'nameInvalid' | 'exists' | 'duplicate';

export interface McpImportEntry {
  /** 预览行的稳定键（条目序号）。 */
  key: string;
  /** 源里的名字（映射的键 / name 字段）；单条对象没写名字时为空串。 */
  sourceName: string;
  /** 合法化后的名称（slug 化失败时为空串，由用户填）。 */
  name: string;
  label: string;
  transport: McpTransport;
  url: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  authHeader?: string;
  enabled: boolean;
  warnings: McpImportWarning[];
  /** 解析阶段就确定不能导入的原因（名称相关的在 assessImport 里判定）。 */
  problem?: McpImportProblem;
}

export type McpImportCandidate = McpImportEntry;

export type McpImportError =
  | { kind: 'empty' }
  | { kind: 'syntax'; code: LooseJsonErrorCode; line: number; column: number; found?: string }
  | { kind: 'unrecognized' }
  | { kind: 'noEntries' };

export type McpImportResult = { ok: true; format: McpImportFormat; entries: McpImportEntry[] } | { ok: false; error: McpImportError };

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const HTTP_TYPES = new Set(['http', 'streamable-http', 'streamablehttp', 'sse']);
const SERVER_KEYS = ['command', 'url', 'serverUrl', 'httpUrl', 'type', 'transport'];

/** 像不像一条 server 配置（判定「单条对象 / 裸映射」用）。 */
function looksLikeServer(value: unknown): value is Dict {
  return isDict(value) && SERVER_KEYS.some((key) => value[key] !== undefined);
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function readArgs(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const parsed = splitShellArgs(raw);
    return parsed.ok ? parsed.args : [raw];
  }
  if (!Array.isArray(raw)) return [];
  return raw.map(scalarText).filter((arg): arg is string => arg !== undefined);
}

function readEnv(raw: unknown): Record<string, string> {
  if (!isDict(raw)) return {};
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const text = scalarText(value);
    if (text !== undefined) env[key] = text;
  }
  return env;
}

function validHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/** 一条源配置 → 预览条目。 */
export function entryFrom(raw: unknown, sourceName: string, key: string): McpImportEntry {
  const base: McpImportEntry = {
    key,
    sourceName,
    name: '',
    label: sourceName,
    transport: 'stdio',
    url: '',
    command: '',
    args: [],
    env: {},
    enabled: true,
    warnings: [],
  };
  if (!isDict(raw)) return { ...base, name: slugifyServerName(sourceName), problem: 'notObject' };
  const warnings: McpImportWarning[] = [];
  const name = isValidServerName(sourceName) ? sourceName : slugifyServerName(sourceName);
  if (sourceName !== '' && name !== '' && name !== sourceName) warnings.push('renamed');
  const label = str(raw.label) ?? str(raw.displayName) ?? str(raw.title) ?? sourceName;
  const type = (str(raw.type) ?? str(raw.transport) ?? '').toLowerCase();
  const url = str(raw.url) ?? str(raw.serverUrl) ?? str(raw.httpUrl) ?? '';
  // Zed 写法：command 是 {path, args}
  const commandObject = isDict(raw.command) ? raw.command : undefined;
  const command = str(raw.command) ?? str(commandObject?.path) ?? '';
  const enabled = raw.enabled !== false && raw.disabled !== true;
  if (!enabled) warnings.push('disabled');
  const entry: McpImportEntry = { ...base, name, label: label === '' ? name : label, enabled, warnings };

  const stdio = type === 'stdio' || (command !== '' && !HTTP_TYPES.has(type));
  if (stdio) {
    if (command === '') return { ...entry, problem: 'noTransport' };
    entry.command = command;
    entry.args = readArgs(raw.args ?? commandObject?.args);
    entry.env = readEnv(raw.env ?? commandObject?.env);
    if (raw.cwd !== undefined) warnings.push('cwdIgnored');
    if (raw.envFile !== undefined) warnings.push('envFileIgnored');
  } else {
    if (url === '') return { ...entry, transport: 'http', problem: 'noTransport' };
    entry.transport = 'http';
    entry.url = url;
    if (!validHttpUrl(url)) return { ...entry, problem: 'badUrl' };
    if (type === 'sse' || (type === '' && /\/sse\/?(?:[?#].*)?$/.test(url))) warnings.push('sseAsHttp');
    const headers = isDict(raw.headers) ? raw.headers : {};
    const authKey = Object.keys(headers).find((header) => header.toLowerCase() === 'authorization');
    const authHeader = (authKey !== undefined ? scalarText(headers[authKey]) : undefined) ?? str(raw.authHeader);
    if (authHeader !== undefined && authHeader !== '') entry.authHeader = authHeader;
    if (Object.keys(headers).some((header) => header !== authKey)) warnings.push('headersIgnored');
    if (isDict(raw.env) && Object.keys(raw.env).length > 0) warnings.push('envIgnored');
  }
  const texts = [entry.url, entry.command, ...entry.args, ...Object.values(entry.env), entry.authHeader ?? ''];
  if (texts.some((text) => text.includes('${'))) warnings.push('placeholders');
  return entry;
}

function fromMap(map: Dict): McpImportEntry[] {
  return Object.entries(map).map(([name, raw], index) => entryFrom(raw, name, String(index)));
}

function fromArray(list: unknown[]): McpImportEntry[] {
  return list.map((raw, index) => entryFrom(raw, isDict(raw) ? (str(raw.name) ?? '') : '', String(index)));
}

/** 外层结构识别：返回格式与条目；认不出返回 undefined。 */
function readRoot(root: unknown): { format: McpImportFormat; entries: McpImportEntry[] } | undefined {
  if (Array.isArray(root)) return { format: 'array', entries: fromArray(root) };
  if (!isDict(root)) return undefined;
  const nested = isDict(root.mcp) && root.servers === undefined ? root.mcp : root;
  for (const [field, format] of [['mcpServers', 'mcpServers'], ['servers', 'vscode']] as const) {
    const inner = nested[field];
    if (isDict(inner)) return { format, entries: fromMap(inner) };
    if (Array.isArray(inner)) return { format: 'array', entries: fromArray(inner) };
  }
  if (looksLikeServer(root)) return { format: 'single', entries: [entryFrom(root, str(root.name) ?? '', '0')] };
  const values = Object.values(root);
  if (values.length > 0 && values.every(looksLikeServer)) return { format: 'map', entries: fromMap(root) };
  return undefined;
}

/** 从 README 只复制了 `"name": {...}` 片段（没有外层花括号）。 */
const FRAGMENT = /^\s*(?:"[^"\n]+"|'[^'\n]+'|[A-Za-z_$][\w$-]*)\s*:/;

export function parseMcpImport(text: string): McpImportResult {
  if (text.trim() === '') return { ok: false, error: { kind: 'empty' } };
  let parsed = parseLooseJson(text);
  if (!parsed.ok && FRAGMENT.test(text)) {
    const wrapped = parseLooseJson(`{${text}\n}`);
    // 片段补花括号重解：报错位置换算回原文（只在第一行多了一个字符）
    parsed = wrapped.ok
      ? wrapped
      : {
          ok: false,
          error: { ...wrapped.error, offset: wrapped.error.offset - 1, column: wrapped.error.line === 1 ? wrapped.error.column - 1 : wrapped.error.column },
        };
  }
  if (!parsed.ok) {
    const { code, line, column, found } = parsed.error;
    return { ok: false, error: { kind: 'syntax', code, line, column, ...(found !== undefined ? { found } : {}) } };
  }
  const root = readRoot(parsed.value);
  if (root === undefined) return { ok: false, error: { kind: 'unrecognized' } };
  if (root.entries.length === 0) return { ok: false, error: { kind: 'noEntries' } };
  return { ok: true, ...root };
}

/**
 * 结合已有名称与用户改名，判定每条能否导入：名称为空 / 不合法 / 已存在（将跳过）/ 与前面的条目重名。
 * overrides：预览里用户就地改的名字（按条目 key）。
 */
export function assessImport(
  entries: readonly McpImportEntry[],
  existingNames: ReadonlySet<string>,
  overrides: Readonly<Record<string, string>> = {},
): McpImportCandidate[] {
  const seen = new Set<string>();
  return entries.map((entry) => {
    const name = (overrides[entry.key] ?? entry.name).trim();
    let problem = entry.problem;
    if (problem === undefined) {
      if (name === '') problem = 'nameMissing';
      else if (!isValidServerName(name)) problem = 'nameInvalid';
      else if (existingNames.has(name)) problem = 'exists';
      else if (seen.has(name)) problem = 'duplicate';
    }
    if (problem === undefined) seen.add(name);
    const candidate: McpImportCandidate = { ...entry, name };
    if (problem === undefined) delete candidate.problem;
    else candidate.problem = problem;
    return candidate;
  });
}

/** 名称问题可由用户在预览里改名解决（其余问题只能改源 JSON）。 */
export function isNameProblem(problem: McpImportProblem | undefined): boolean {
  return problem === 'nameMissing' || problem === 'nameInvalid' || problem === 'duplicate';
}

/** 可导入的条目 → POST 入参（源里停用的保持停用；显示名缺省用名称）。 */
export function candidateToInput(candidate: McpImportCandidate): McpServerInput {
  const input: McpServerInput = { name: candidate.name, label: candidate.label.trim() === '' ? candidate.name : candidate.label.trim() };
  if (!candidate.enabled) input.enabled = false;
  if (candidate.transport === 'http') {
    input.url = candidate.url;
    if (candidate.authHeader !== undefined) input.authHeader = candidate.authHeader;
  } else {
    input.command = candidate.command;
    input.args = [...candidate.args];
    if (Object.keys(candidate.env).length > 0) input.env = { ...candidate.env };
  }
  return input;
}
