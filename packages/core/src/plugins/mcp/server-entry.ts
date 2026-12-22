/**
 * MCP server 配置条目与增删改入参（纯函数，不依赖 Cordis；McpCenter 的 add / update / patch 共用）。
 *
 * - 条目 schema（配置中心 mcp.servers 的数组元素）：传输二选一——HTTP 型填 url（可配 authHeader），
 *   stdio 型填 command + args + env（env 叠在 SDK 消毒默认集 PATH / HOME… 之上，值永不回显）；
 * - McpServerInput（POST / PUT，形状见 @cpmo/protocol mcp.ts）→ 条目：label 缺省 name；
 *   authHeader：undefined = 不变（POST 即不设）、'' = 清除、其它 = 设为该值；
 *   env：undefined = 不变；对象 = 整体替换，值为 null = 沿用已存的值（只对已存在的键有效）；
 *   enabled：POST 缺省 true，PUT 缺省沿用原值；改名不支持（PUT 的 name 省略或须与路径一致）；
 * - McpServerPatch（PATCH）：只改 enabled / label / authHeader，其余字段（env / command / args / url）原样保留。
 * 校验失败一律抛 AdminValidationError（路由 400），消息说清是哪个字段。
 */
import { z } from 'zod';
import { AdminValidationError, toAdminValidationError } from '@cpmo/protocol';

/** 校验失败的统一前缀（与工具开关等写入口的「xx校验失败：…」同口径）。 */
const LABEL = 'MCP 服务校验失败';
/** 环境变量名：字母或下划线开头的 [A-Za-z0-9_]（POSIX 口径，≤128 字符）。 */
export const MCP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** 单个环境变量值上限（够放 JSON 凭据，挡住误贴的整份文件）。 */
export const MCP_ENV_VALUE_MAX = 32_768;
/** 单个 server 的环境变量个数上限。 */
export const MCP_ENV_MAX_KEYS = 64;

const envSchema = z
  .record(
    z.string().regex(MCP_ENV_KEY_PATTERN, '环境变量名须为字母或下划线开头的 [A-Za-z0-9_]，≤128 字符'),
    z.string().max(MCP_ENV_VALUE_MAX, `环境变量值不能超过 ${MCP_ENV_VALUE_MAX} 字符`),
  )
  .refine((env) => Object.keys(env).length <= MCP_ENV_MAX_KEYS, { message: `环境变量最多 ${MCP_ENV_MAX_KEYS} 个` });

export const mcpServerEntrySchema = z
  .object({
    /** server 标识（进工具名前缀 mcp_<name>_*）。 */
    name: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, 'server 名须为小写字母开头的 [a-z0-9-]，≤64 字符'),
    label: z.string().min(1),
    /** HTTP 型 server 的端点（stdio 型留空，配 command）。 */
    url: z.string().default(''),
    enabled: z.boolean(),
    /** 自定义 Authorization 头原文（缺省用统一 Bearer Token mcp.apiKey；stdio 型无意义）。 */
    authHeader: z.string().optional(),
    /** stdio 型 server 的启动命令（如 npx；有 command 即走 stdio 传输，进程随连接起停）。 */
    command: z.string().optional(),
    args: z.array(z.string()).optional(),
    /** stdio 型子进程额外环境变量（叠在 SDK 消毒默认集之上；HTTP 型无意义）。值不经任何接口回显。 */
    env: envSchema.optional(),
  })
  .refine((entry) => entry.url !== '' || (entry.command !== undefined && entry.command !== ''), {
    message: 'server 需要 url（HTTP 型）或 command（stdio 型）之一',
  });

export type McpServerEntry = z.infer<typeof mcpServerEntrySchema>;

/** stdio 型 server（有 command 即走子进程传输；url 被忽略，鉴权头无意义）。 */
export function isStdioServer(server: McpServerEntry): server is McpServerEntry & { command: string } {
  return server.command !== undefined && server.command !== '';
}

/** POST / PUT 入参（McpServerInput）：多余字段剥掉（粘贴来的 JSON 常带 type / transport 之类）。 */
const serverInputSchema = z.object({
  name: z.string().optional(),
  label: z.string().optional(),
  url: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
  authHeader: z.string().optional(),
  env: z.record(z.string().nullable()).optional(),
});
type ServerInput = z.infer<typeof serverInputSchema>;

/** PATCH 入参（McpServerPatch）允许的键：别的键（env / url / command…）不静默吞掉，指路 PUT。 */
const PATCH_KEYS = ['enabled', 'label', 'authHeader'] as const;
const serverPatchSchema = z.object({
  enabled: z.boolean().optional(),
  label: z.string().optional(),
  authHeader: z.string().optional(),
});

function fail(message: string): AdminValidationError {
  return new AdminValidationError(`${LABEL}：${message}`);
}

function parseWith<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw toAdminValidationError(parsed.error, LABEL);
  return parsed.data;
}

/** 最终条目再过一遍条目 schema（与配置中心 PUT /config/mcp 同口径：坏值绝不落库）。 */
function validateEntry(entry: Record<string, unknown>): McpServerEntry {
  return parseWith(mcpServerEntrySchema, entry);
}

/** 传输字段：url / command 二选一（空串视为没填）；HTTP 型的 args 无意义，丢掉。 */
function transportOf(input: ServerInput): { url: string; command?: string; args?: string[] } {
  const url = input.url?.trim() ?? '';
  const command = input.command?.trim() ?? '';
  if (url !== '' && command !== '') throw fail('url（HTTP 型）与 command（stdio 型）只能二选一');
  if (command !== '') return { url: '', command, ...(input.args !== undefined ? { args: [...input.args] } : {}) };
  if (url !== '') {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      throw fail(`url 不是合法的 http(s) 地址：${url.slice(0, 200)}`);
    }
  }
  return { url };
}

/** authHeader「不变」语义：undefined = 沿用 stored；'' = 清除；其它 = 设为该值（去首尾空白）。 */
function mergeAuthHeader(input: string | undefined, stored: string | undefined): string | undefined {
  if (input === undefined) return stored;
  const trimmed = input.trim();
  return trimmed === '' ? undefined : trimmed;
}

/** env「不变」语义：undefined = 沿用 stored；对象 = 整体替换，null 值沿用 stored 里的同名键（没有就报错）。 */
function mergeEnv(
  input: Record<string, string | null> | undefined,
  stored: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (input === undefined) return stored;
  const next: Record<string, string> = {};
  const missing: string[] = [];
  for (const [rawKey, value] of Object.entries(input)) {
    const key = rawKey.trim();
    if (value !== null) {
      next[key] = value;
      continue;
    }
    const kept = stored?.[key];
    if (kept === undefined) missing.push(key);
    else next[key] = kept;
  }
  if (missing.length > 0) {
    throw fail(`env 里 ${missing.map((key) => `「${key}」`).join('')}为 null（表示沿用已存的值），但该 server 没有已存的同名环境变量`);
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function assemble(
  name: string,
  input: ServerInput,
  enabled: boolean,
  authHeader: string | undefined,
  env: Record<string, string> | undefined,
): McpServerEntry {
  const label = input.label?.trim() ?? '';
  return validateEntry({
    name,
    label: label !== '' ? label : name,
    ...transportOf(input),
    enabled,
    ...(authHeader !== undefined ? { authHeader } : {}),
    ...(env !== undefined ? { env } : {}),
  });
}

/** POST：新建条目（name 必填；enabled 缺省 true；env 的 null 值无从沿用 → 报错）。 */
export function createServerEntry(raw: unknown): McpServerEntry {
  const input = parseWith(serverInputSchema, raw);
  const name = input.name?.trim() ?? '';
  if (name === '') throw fail('name 必填（小写字母开头的 [a-z0-9-]，≤64 字符）');
  return assemble(name, input, input.enabled ?? true, mergeAuthHeader(input.authHeader, undefined), mergeEnv(input.env, undefined));
}

/** PUT：整条更新（传输 / 参数 / 显示名按入参重写；enabled / authHeader / env 按「不变」语义与已存条目合并）。 */
export function updateServerEntry(existing: McpServerEntry, raw: unknown): McpServerEntry {
  const input = parseWith(serverInputSchema, raw);
  if (input.name !== undefined && input.name.trim() !== existing.name) {
    throw fail(`请求体 name「${input.name}」与路径「${existing.name}」不一致（不支持改名：删了重加）`);
  }
  return assemble(
    existing.name,
    input,
    input.enabled ?? existing.enabled,
    mergeAuthHeader(input.authHeader, existing.authHeader),
    mergeEnv(input.env, existing.env),
  );
}

/** PATCH：只改启停 / 显示名 / 鉴权头，其余字段原样保留（env、command、args 绝不因启停被抹掉）。 */
export function patchServerEntry(existing: McpServerEntry, raw: unknown): McpServerEntry {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
    const unknownKeys = Object.keys(raw).filter((key) => !(PATCH_KEYS as readonly string[]).includes(key));
    if (unknownKeys.length > 0) {
      throw fail(`PATCH 只改 enabled / label / authHeader（收到 ${unknownKeys.join('、')}）；改传输、参数或环境变量请用 PUT`);
    }
  }
  const patch = parseWith(serverPatchSchema, raw);
  const next: Record<string, unknown> = { ...existing };
  if (patch.enabled !== undefined) next.enabled = patch.enabled;
  if (patch.label !== undefined) next.label = patch.label.trim() !== '' ? patch.label.trim() : existing.name;
  if (patch.authHeader !== undefined) {
    const authHeader = mergeAuthHeader(patch.authHeader, existing.authHeader);
    if (authHeader === undefined) delete next.authHeader;
    else next.authHeader = authHeader;
  }
  return validateEntry(next);
}

/** 两版条目的连接参数是否不同（url / command / args / env / authHeader：变了就要重连才生效）。 */
export function connectionChanged(previous: McpServerEntry, next: McpServerEntry): boolean {
  const pick = (entry: McpServerEntry) =>
    JSON.stringify([entry.url, entry.command ?? '', entry.args ?? [], entry.env ?? {}, entry.authHeader ?? '']);
  return pick(previous) !== pick(next);
}
