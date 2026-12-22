/**
 * 各 CLI 的 MCP 注入配置生成（纯函数）：把 MCP 桥端点（url + token）翻译成各家 CLI 认的参数 / 环境变量 / 配置文件。
 *
 * 统一原则：
 * - token 不进命令行参数（ps 对本机所有用户可见）：走环境变量（bearer_token_env_var / `!!js` / OPENCODE_CONFIG_CONTENT
 *   / CODEX_CONFIG）或 0600 临时文件（files 由调用方写入、运行结束删除）；
 * - 工具超时统一 600s：必须大于提问超时（120s），各家默认值有低至 60s 的（codex / dsh）；
 * - 只追加我们自己这一个 server，不改、不覆盖用户已有的全局 MCP 配置（例如 Claude 不加 --strict-mcp-config）。
 */
import { join } from 'node:path';
import type { AcpMcpServer } from './acp-types';
import { PRODUCT_ENV_ALIASES } from '@cpmo/protocol';

export const MCP_BRIDGE_TOOL_TIMEOUT_SEC = 600;
export const MCP_BRIDGE_STARTUP_TIMEOUT_SEC = 30;
/** 承载 token 的环境变量名（codex / grok 的 bearer_token_env_var、dsh 的 `!!js` 都读它）。 */
export const MCP_BRIDGE_TOKEN_ENV = 'CPMO_MCP_TOKEN';
/**
 * 更名（CPM Harness → CPM-o Desktop）前的旧名。这个变量的**名字本身**会被写进 codex / grok 的
 * `bearer_token_env_var` 与 dsh 的 `!!js` 模板，而用户手里可能还留着写死旧名的配置 / 补丁，
 * 所以给子进程注入时两个名字都设上（值相同），新旧配置都能读到 token。
 */
export const MCP_BRIDGE_TOKEN_ENV_LEGACY = PRODUCT_ENV_ALIASES[MCP_BRIDGE_TOKEN_ENV];

/** 注入子进程的 token 环境变量对：新名为主、旧名兼容。 */
export function mcpBridgeTokenEnv(token: string): Record<string, string> {
  return { [MCP_BRIDGE_TOKEN_ENV]: token, [MCP_BRIDGE_TOKEN_ENV_LEGACY]: token };
}
/** 各家都接受的 server 名（dsh 最严：[A-Za-z0-9_-]{1,32}）。 */
const SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

export interface McpBridgeEndpoint {
  /** server 名（子智能体里工具名形如 mcp__<name>__ask_user）。 */
  name: string;
  url: string;
  token: string;
  /** 缺省 600。 */
  toolTimeoutSec?: number;
}

/** 一次注入：追加的 CLI 参数、环境变量，以及需先写入（mode 0600）、运行后删除的文件。 */
export interface CliMcpInjection {
  args: string[];
  env: Record<string, string>;
  files: Array<{ path: string; content: string; mode: number }>;
}

export function endpointFromRegistration(
  reg: { serverName: string; url: string; token: string },
  toolTimeoutSec?: number,
): McpBridgeEndpoint {
  return { name: reg.serverName, url: reg.url, token: reg.token, ...(toolTimeoutSec !== undefined ? { toolTimeoutSec } : {}) };
}

function checked(ep: McpBridgeEndpoint): McpBridgeEndpoint & { toolTimeoutSec: number } {
  if (!SERVER_NAME_PATTERN.test(ep.name)) throw new Error(`MCP server 名不合法：${ep.name}`);
  if (!/^https?:\/\//.test(ep.url)) throw new Error(`MCP 桥地址不合法：${ep.url}`);
  const toolTimeoutSec = ep.toolTimeoutSec ?? MCP_BRIDGE_TOOL_TIMEOUT_SEC;
  if (!Number.isInteger(toolTimeoutSec) || toolTimeoutSec <= 0) throw new Error(`工具超时不合法：${toolTimeoutSec}`);
  return { ...ep, toolTimeoutSec };
}

function bearer(ep: McpBridgeEndpoint): string {
  return `Bearer ${ep.token}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** 深合并（右侧覆盖左侧；只递归普通对象）。 */
export function mergeConfig(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    const prev = out[k];
    out[k] = isPlainObject(prev) && isPlainObject(v) ? mergeConfig(prev, v) : v;
  }
  return out;
}

/** TOML 基本字符串（JSON 转义序列是它的子集）。 */
function tomlString(s: string): string {
  return JSON.stringify(s);
}

// ─── Claude Code ───

/** --mcp-config 的 JSON（http server；timeout 为单 server 工具超时 ms；alwaysLoad 防被工具搜索延迟加载）。 */
export function claudeMcpConfigJson(endpoint: McpBridgeEndpoint): string {
  const ep = checked(endpoint);
  return JSON.stringify({
    mcpServers: {
      [ep.name]: {
        type: 'http',
        url: ep.url,
        headers: { Authorization: bearer(ep) },
        timeout: ep.toolTimeoutSec * 1000,
        alwaysLoad: true,
      },
    },
  });
}

/**
 * Claude Code：`--mcp-config <0600 文件>`（文件里含 token，故不直接把 JSON 放进参数）。
 * 注意 --mcp-config 是变长参数：args 要放在其它 `--` 选项之前，不能紧挨位置参数（任务描述）之前。
 */
export function claudeMcpInjection(endpoint: McpBridgeEndpoint, opts: { configDir: string }): CliMcpInjection {
  const path = join(opts.configDir, 'claude-mcp.json');
  return {
    args: ['--mcp-config', path],
    env: {},
    files: [{ path, content: claudeMcpConfigJson(endpoint), mode: 0o600 }],
  };
}

// ─── Codex ───

/** codex 的 mcp_servers.<name> 表（token 由 bearer_token_env_var 指向的环境变量提供）。 */
export function codexMcpServerConfig(endpoint: McpBridgeEndpoint): Record<string, unknown> {
  const ep = checked(endpoint);
  return {
    url: ep.url,
    bearer_token_env_var: MCP_BRIDGE_TOKEN_ENV,
    startup_timeout_sec: MCP_BRIDGE_STARTUP_TIMEOUT_SEC,
    tool_timeout_sec: ep.toolTimeoutSec,
  };
}

/** `codex exec` 等：一组 `-c mcp_servers.<name>.<key>=<toml>` 覆盖 + token 环境变量。 */
export function codexMcpInjection(endpoint: McpBridgeEndpoint): CliMcpInjection {
  const ep = checked(endpoint);
  const args: string[] = [];
  for (const [key, value] of Object.entries(codexMcpServerConfig(ep))) {
    const toml = typeof value === 'string' ? tomlString(value) : String(value);
    args.push('-c', `mcp_servers.${ep.name}.${key}=${toml}`);
  }
  return { args, env: mcpBridgeTokenEnv(ep.token), files: [] };
}

/**
 * codex-acp 适配器：经 CODEX_CONFIG（JSON，合并进 Codex 会话配置）注入，才能带上 tool_timeout_sec。
 * 此时 session/new 的 mcpServers 必须为空——适配器会用它整体覆盖 mcp_servers，且不带超时（默认 60s）。
 */
export function codexAcpMcpInjection(endpoint: McpBridgeEndpoint, baseConfig: Record<string, unknown> = {}): CliMcpInjection {
  const ep = checked(endpoint);
  const config = mergeConfig(baseConfig, { mcp_servers: { [ep.name]: codexMcpServerConfig(ep) } });
  return { args: [], env: { CODEX_CONFIG: JSON.stringify(config), ...mcpBridgeTokenEnv(ep.token) }, files: [] };
}

// ─── OpenCode ───

/** opencode 的 mcp.<name>（remote；timeout ms 同时作用于该 server 的工具调用；关掉 OAuth 自动探测）。 */
export function opencodeMcpServerConfig(endpoint: McpBridgeEndpoint): Record<string, unknown> {
  const ep = checked(endpoint);
  return {
    type: 'remote',
    url: ep.url,
    headers: { Authorization: bearer(ep) },
    enabled: true,
    oauth: false,
    timeout: ep.toolTimeoutSec * 1000,
  };
}

/** `opencode run` / `opencode acp` 共用：OPENCODE_CONFIG_CONTENT（与 baseConfig 深合并，不动用户配置文件）。 */
export function opencodeMcpInjection(endpoint: McpBridgeEndpoint, baseConfig: Record<string, unknown> = {}): CliMcpInjection {
  const ep = checked(endpoint);
  const config = mergeConfig(baseConfig, { mcp: { [ep.name]: opencodeMcpServerConfig(ep) } });
  return { args: [], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }, files: [] };
}

// ─── Grok ───

/**
 * Grok 的 `[mcp_servers.<name>]` TOML 片段（token 走 bearer_token_env_var）。grok 只从
 * ~/.grok/config.toml 或项目内 .grok/config.toml 读它，二者都不该由我们写——优先走 ACP mcpServers；
 * 这里只供调用方自行决定落点（例如临时 GROK 项目目录）。
 */
export function grokMcpToml(endpoint: McpBridgeEndpoint): { toml: string; env: Record<string, string> } {
  const ep = checked(endpoint);
  const toml = [
    `[mcp_servers.${ep.name}]`,
    `url = ${tomlString(ep.url)}`,
    `bearer_token_env_var = ${tomlString(MCP_BRIDGE_TOKEN_ENV)}`,
    `startup_timeout_sec = ${MCP_BRIDGE_STARTUP_TIMEOUT_SEC}`,
    `tool_timeout_sec = ${ep.toolTimeoutSec}`,
    '',
  ].join('\n');
  return { toml, env: mcpBridgeTokenEnv(ep.token) };
}

// ─── dsh ───

/** dsh 隐私补丁：关掉 session-log-deepseek（向官方 API 回传会话日志）。遥测另由 DSH_TELEMETRY_DISABLED 关。 */
export const DSH_PRIVACY_PATCH_YAML = ['- id: session-log-deepseek', '  disabled: true', ''].join('\n');

/**
 * dsh 的 dsh-mcp-client 条目（streamable-http；token 经 `!!js` 从环境变量读，文件里不落明文）。
 * 覆盖层里新增条目必须包在 `- insert:` 里（裸条目按 id 定位已有条目，找不到即被跳过）。
 */
export function dshMcpPatchYaml(endpoint: McpBridgeEndpoint): string {
  const ep = checked(endpoint);
  return [
    '- insert:',
    `    - id: mcp-${ep.name.replace(/_/g, '-')}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    `        serverName: ${ep.name}`,
    '        transport: streamable-http',
    `        url: '${ep.url}'`,
    '        headers:',
    `          Authorization: !!js '\`Bearer \${process.env.${MCP_BRIDGE_TOKEN_ENV}}\`'`,
    `        toolCallTimeoutMs: ${ep.toolTimeoutSec * 1000}`,
    '',
  ].join('\n');
}

/** dsh（headless / acp 通用）：`--patch <文件>`（隐私补丁 + 可选 MCP 条目）+ 关遥测 + token 环境变量。 */
export function dshPatchInjection(endpoint: McpBridgeEndpoint | undefined, opts: { configDir: string }): CliMcpInjection {
  const path = join(opts.configDir, 'dsh-patch.yml');
  const content = DSH_PRIVACY_PATCH_YAML + (endpoint !== undefined ? dshMcpPatchYaml(endpoint) : '');
  return {
    args: ['--patch', path],
    env: {
      DSH_TELEMETRY_DISABLED: '1',
      ...(endpoint !== undefined ? mcpBridgeTokenEnv(endpoint.token) : {}),
    },
    files: [{ path, content, mode: 0o600 }],
  };
}

// ─── ACP ───

/** ACP session/new / session/load 的 mcpServers 项（http；ACP 没有超时字段，超时取 agent 默认）。 */
export function acpMcpServers(endpoint: McpBridgeEndpoint): AcpMcpServer[] {
  const ep = checked(endpoint);
  return [{ type: 'http', name: ep.name, url: ep.url, headers: [{ name: 'Authorization', value: bearer(ep) }] }];
}
