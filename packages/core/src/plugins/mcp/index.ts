/**
 * mcp 插件 —— MCP（Model Context Protocol）服务接入中心。
 *
 * 用户自配的 MCP server 统一接入（两种传输：HTTP 型 Streamable HTTP / stdio 型子进程）：
 * - 配置面（namespace 'mcp'）：servers json 列表（{name,label,url|command+args+env,enabled,authHeader?}，
 *   默认只预置一项 stdio 型 browser（Playwright MCP，enabled:false），其余由用户自加；
 *   能力页经 POST/PUT/PATCH/DELETE /api/v1/mcp/servers 增删改，见 addServer 等，入参归一在 server-entry.ts）
 *   + namespace 级 apiKey（可选的统一 Bearer Token：HTTP 型 server 未配 authHeader 时使用，
 *   resolveSecret 回退环境变量 MCP_API_KEY；都没有就不带鉴权头）+ prewarm 启动预热开关；
 * - 生命周期：enabled 的 server 惰性连接（prewarm=true 时启动即后台预热，
 *   连接断开后下次工具调用自动重连），listTools 发现工具（15s 超时），
 *   失败→该 server degraded（指数退避封顶 5min），绝不拦其他 server；
 * - 工具注册：发现的工具以 mcp_<server>_<tool> 注册进大脑工具面
 *   （ctx.brain.toolExecutor，与热注册动态工具同一暴露方式）；schema 直用
 *   MCP inputSchema；结果口播截断 ≤2048B 由 BrainToolExecutor 统一施加，
 *   大结果落 memory_l2 工件（kind='artifact'）；
 * - 热生效：配置中心 servers/enabled 变更即连/断 + 注册/注销（不重启）；改了连接参数（url / command / args /
 *   env / authHeader）的在线 server 立即重连；
 * - 不回显密钥：状态视图只说 authHeaderSet、env 只回键名（envKeys）。
 *
 * 旁路纪律：连接失败/发现失败/断连全部折叠为 server 级 degraded 状态与
 * 工具级"[工具失败]"回填消息，绝不抛错反噬大脑 ReAct 循环。
 */
import { Context } from 'cordis';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  TOOL_RESULT_MAX_BYTES,
  toAdminValidationError,
  type McpGateway,
  type McpServerState,
  type McpServerStatusView,
  type McpToolView,
} from '@cpmo/protocol';
import { ConfigurablePlugin, assertNotFileProvided, defineConfigSpec, resolveSecret } from '../../services/configurable';
import { killWindowsProcessTree } from '../../services/platform-exec';
import { TOOL_LAYER_NAMESPACE, TOOL_LAYER_SWITCH_KEY, type BrainToolResult } from '../brain/tools';
import { resolveMcpToolsDeferred } from '../brain/tool-config';
import {
  connectionChanged,
  createServerEntry,
  isStdioServer,
  mcpServerEntrySchema,
  patchServerEntry,
  updateServerEntry,
  type McpServerEntry,
} from './server-entry';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.memory）
import type {} from '../brain';
import type {} from '../memory';

declare module 'cordis' {
  interface Context {
    mcp: McpCenter;
  }
}

// ─── 常量（本插件专用，不外溢 constants.ts） ─────────────────

/** 统一 Bearer Token 的兜底环境变量（优先配置文件 / 配置中心 mcp.apiKey）。 */
export const ENV_MCP_API_KEY = 'MCP_API_KEY';

/** listTools 工具发现超时（连接握手同限）。 */
export const MCP_LIST_TOOLS_TIMEOUT_MS = 15_000;
/** 工具调用超时。 */
export const MCP_CALL_TIMEOUT_MS = 60_000;
/** 断连/失败重试退避：基数与封顶（节制：不风暴重连）。 */
export const MCP_RETRY_BASE_MS = 5_000;
export const MCP_RETRY_MAX_MS = 300_000;

// ─── 配置面 ──────────────────────────────────────────────────

export { mcpServerEntrySchema, isStdioServer, type McpServerEntry } from './server-entry';
export { MCP_ENV_KEY_PATTERN } from './server-entry';

/** stdio 型 server 的子进程参数：env 叠在 SDK 消毒默认集（PATH / HOME / SHELL…）之上，同名以 server.env 为准。 */
export function stdioServerParams(server: McpServerEntry & { command: string }): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  return { command: server.command, args: server.args ?? [], env: { ...getDefaultEnvironment(), ...(server.env ?? {}) } };
}

/**
 * stdio 型 transport（Windows 补齐进程树收尾）：SDK 经 cross-spawn 起子进程，`npx` 这类 .cmd 包装在 Windows 上会经 cmd.exe 包一层；
 * SDK 断开时只结束直接子进程（cmd.exe），真正的 server（与它拉起的浏览器）会成孤儿。Windows 上先按进程树强制结束
 * （taskkill /T /F，没有优雅退出阶段），再走 SDK 自己的收尾；其它平台行为与 SDK 一致。
 */
export class TreeKillingStdioTransport extends StdioClientTransport {
  constructor(
    params: ConstructorParameters<typeof StdioClientTransport>[0],
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly killTree: (pid: number) => void = (pid) => killWindowsProcessTree(pid),
  ) {
    super(params);
  }

  override async close(): Promise<void> {
    const pid = this.pid;
    if (this.platform === 'win32' && pid !== null) {
      try {
        this.killTree(pid);
      } catch {
        // 结束不掉也照常走 SDK 收尾
      }
    }
    await super.close();
  }
}

/** 默认预置（首启种子）：只有一项 stdio 型浏览器操作，默认关；HTTP 型 server 由用户按需自加。 */
export const MCP_DEFAULT_SERVERS: readonly McpServerEntry[] = [
  // 浏览器操作（browser use）：官方 Playwright MCP，stdio 起本机 Chrome（channel=chrome 免下载 Chromium）。
  // 默认关；工具注册为 mcp_browser_*（mcp_ 前缀天然过授权门）。无头部署勿开。
  {
    name: 'browser',
    label: '浏览器操作（Playwright MCP）',
    url: '',
    enabled: false,
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '--browser', 'chrome'],
  },
];

export const mcpConfigSpec = defineConfigSpec({
  namespace: 'mcp',
  label: 'MCP 服务',
  description: 'MCP server 接入（HTTP / stdio 两型，用户自配）：server 列表与启停、可选的统一 Bearer Token、启动预热。',
  schema: z.object({
    servers: z.array(mcpServerEntrySchema),
    apiKey: z.string(),
    prewarm: z.boolean(),
  }),
  defaults: {
    servers: [...MCP_DEFAULT_SERVERS],
    apiKey: '',
    prewarm: true,
  },
  uiHints: {
    servers: {
      label: 'MCP 服务列表',
      help:
        '每项 {name,label,enabled} 加传输二选一：HTTP 型填 url（Streamable HTTP，可配 authHeader 鉴权头原文），' +
        'stdio 型填 command + args（本机子进程，随连接起停），可加 env（{变量名: 值}，叠在 PATH/HOME 等默认环境之上）。' +
        '工具以 mcp_<name>_<tool> 注册进任务模型工具面；改动热生效（连/断 + 工具注册/注销，改了连接参数的在线 server 立即重连）。' +
        '能力页「MCP 服务」可增删改与启停（POST/PUT/PATCH/DELETE /api/v1/mcp/servers；状态接口不回显 authHeader 与 env 的值）。' +
        '默认只预置浏览器操作（Playwright MCP，默认关）。',
      tier: 'common',
    },
    apiKey: {
      label: '统一 Bearer Token',
      help:
        '可选：HTTP 型 server 未单独配置鉴权头（authHeader）时，以 Authorization: Bearer <Token> 发给它；stdio 型不使用。' +
        '会发给所有未配 authHeader 的 HTTP server——不同服务的密钥请逐个填 authHeader。' +
        '明文存本地 SQLite（单机库）；留空回退环境变量 MCP_API_KEY，都没有则不带鉴权头。',
      tier: 'common',
      secret: true,
    },
    prewarm: {
      label: '启动预热',
      help: '开启时进程启动即后台连接已启用的 server 并发现工具；关闭则等手动刷新/配置变更再连（惰性）。',
      tier: 'advanced',
    },
  },
});

// ─── 运行时状态 ──────────────────────────────────────────────

/** server 内部连接态（视图 state 在此之上叠加 disabled 判定）。 */
type RuntimeState = 'idle' | 'connecting' | 'connected' | 'degraded';

interface ServerRuntime {
  client: Client | null;
  state: RuntimeState;
  tools: McpToolView[];
  /** 已注册进大脑工具面的名字（重发现/停用时按此注销）。 */
  registeredNames: string[];
  /** 注册时的按需装载口径（brain-tools.mcpToolsDeferred 翻转后据此判断要不要重注册）。 */
  registeredDeferred?: boolean;
  /** 最近一次发现到的原始工具清单（翻转按需口径时免重连直接重注册）。 */
  discovered?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
  lastError?: string;
  connectedAt?: number;
  /** 连续失败次数（退避指数）。 */
  attempts: number;
  /** 下次允许重试时刻（epoch ms；手动刷新重置）。 */
  nextRetryAt: number;
  connectPromise?: Promise<void>;
}

/** 测试注入的 transport 工厂（缺省 Streamable HTTP）。 */
export type McpTransportFactory = (server: McpServerEntry, headers: Record<string, string>) => Transport;

export interface McpPluginConfig {
  createTransport?: McpTransportFactory;
}

/** 工具名消毒：mcp_<server>_<tool>，统一 [a-z0-9_]。 */
function sanitizeToolName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** 某 server 注册进大脑工具面的工具名前缀 mcp_<消毒后的 server 名>_（server 名里的 `-` 消毒成 `_`；注册与删除时剪残留共用）。 */
function mcpToolNamePrefix(serverName: string): string {
  return `mcp_${sanitizeToolName(serverName)}_`;
}

/** interaction.profiles（interaction-bridge 的评测 / 运行档位，各档位 frontendTools 是前台直调的工具名单）。 */
const INTERACTION_NAMESPACE = 'interaction';
const INTERACTION_PROFILES_KEY = 'profiles';

/**
 * 删 server 时判定一个工具名是不是它留下的：以它的前缀开头，且不归仍在的 server——
 * 仍在的 server 前缀同样长或更长也能匹配上的（如删 a 时的 mcp_a_b_*，可能属于 a-b；
 * 或两个 server 消毒后同名）、或正是仍在的 server 此刻已注册的名字，一律照留：宁可留一条残留，不误删别的 server 的设置。
 */
function removedServerToolMatcher(
  removed: string,
  remaining: readonly string[],
  registeredByRemaining: ReadonlySet<string>,
): (toolName: string) => boolean {
  const prefix = mcpToolNamePrefix(removed);
  const keptPrefixes = remaining.map(mcpToolNamePrefix).filter((other) => other.length >= prefix.length);
  return (toolName) =>
    toolName.startsWith(prefix) &&
    !registeredByRemaining.has(toolName) &&
    !keptPrefixes.some((other) => toolName.startsWith(other));
}

/** tools.switchOverrides（{ 工具名: 三层开关 }）剪掉命中的键；没有可剪的（或形状不对）返回 undefined。 */
function pruneSwitchOverrides(value: unknown, owned: (toolName: string) => boolean): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  const kept = entries.filter(([toolName]) => !owned(toolName));
  return kept.length === entries.length ? undefined : Object.fromEntries(kept);
}

/** interaction.profiles 各档位 frontendTools 剪掉命中的名字（其它档位 / 字段原样）；没有可剪的（或形状不对）返回 undefined。 */
function pruneProfileFrontendTools(value: unknown, owned: (toolName: string) => boolean): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  let changed = false;
  const next = value.map((profile: unknown) => {
    if (profile === null || typeof profile !== 'object') return profile;
    const tools = (profile as { frontendTools?: unknown }).frontendTools;
    if (!Array.isArray(tools)) return profile;
    const kept = tools.filter((toolName) => typeof toolName !== 'string' || !owned(toolName));
    if (kept.length === tools.length) return profile;
    changed = true;
    return { ...(profile as Record<string, unknown>), frontendTools: kept };
  });
  return changed ? next : undefined;
}

/** 带截止的 promise 包装（超时不取消底层操作，由调用方善后关连接）。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** CallToolResult content → 可口播文本（text 直取；其余类型标注占位）。 */
function flattenContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content as Array<Record<string, unknown>>) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (typeof item.type === 'string') {
      const uri = (item.resource as { uri?: string } | undefined)?.uri;
      parts.push(`[${item.type} 内容${uri !== undefined ? ` ${uri}` : ''}]`);
    }
  }
  return parts.join('\n').trim();
}

/** 连接 / 发现失败原因的展示上限（能力页卡头一行摘要）。 */
const MCP_ERROR_SUMMARY_MAX = 200;

/**
 * 连接失败原因 → 一行摘要：HTTP 型端点回错误页时，SDK 报错里会夹整段 HTML 正文——
 * 从第一个 HTML 标签起整段丢掉、有 <title> 就补上标题，再折叠空白并截断（原文仍进日志）。
 */
export function summarizeConnectError(error: unknown): string {
  const raw = String(error instanceof Error ? error.message : error);
  const htmlStart = raw.search(/<(?:!doctype|html|head|body)\b/i);
  let text = raw;
  if (htmlStart >= 0) {
    const title = /<title[^>]*>([^<]*)<\/title>/i.exec(raw)?.[1]?.trim() ?? '';
    text = `${raw.slice(0, htmlStart).trim()} ${title}`;
  }
  const collapsed = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return collapsed.length > MCP_ERROR_SUMMARY_MAX ? `${collapsed.slice(0, MCP_ERROR_SUMMARY_MAX - 1)}…` : collapsed;
}

export class McpCenter extends ConfigurablePlugin<typeof mcpConfigSpec.schema> {
  private readonly runtimes = new Map<string, ServerRuntime>();
  private readonly createTransport: McpTransportFactory;
  private disposed = false;

  constructor(ctx: Context, config: McpPluginConfig = {}) {
    super(ctx, mcpConfigSpec);
    this.createTransport =
      config.createTransport ??
      ((server, headers) =>
        isStdioServer(server)
          ? // stdio 型：进程随连接起停（连=spawn，断=kill）；PATH 等基础环境经 SDK 消毒默认集，server.env 叠在其上
            new TreeKillingStdioTransport(stdioServerParams(server))
          : new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }));
    // 启动预热（不阻塞装载；prewarm=false 走纯惰性：等刷新/配置变更/工具调用）
    if (this.config.prewarm) {
      queueMicrotask(() => {
        if (!this.disposed) void this.syncServers();
      });
    }
    // brain-tools.mcpToolsDeferred 翻转：已连接 server 的工具按新口径重注册（不重连；基类只订阅本 namespace，这里另订一条）
    const unsubscribeDeferred = ctx.configCenter.subscribe((namespace) => {
      if (namespace !== 'brain-tools' || this.disposed) return;
      const deferred = resolveMcpToolsDeferred(ctx.configCenter);
      for (const [name, runtime] of this.runtimes) {
        if (runtime.discovered === undefined || runtime.registeredDeferred === deferred) continue;
        const server = this.serverConfig(name);
        if (server !== undefined && server.enabled) this.registerTools(server, runtime.discovered);
      }
    });
    ctx.on('dispose', () => {
      this.disposed = true;
      unsubscribeDeferred();
      void this.disconnectAll();
    });
  }

  /** 配置热生效：servers/enabled/插件级开关变更 → 连/断 + 注册/注销。 */
  protected override onConfigChanged(): void {
    void this.syncServers();
  }

  // ─── 对外查询面（gateway / topology） ──────────────────────

  /** 全部 server 状态视图（配置顺序）。 */
  listServers(): McpServerStatusView[] {
    return this.config.servers.map((server) => this.viewOf(server));
  }

  /** 拓扑聚合摘要（enabled/连接态/工具数）。 */
  statusSummary(): { enabled: number; connected: number; connecting: number; degraded: number; toolCount: number } {
    const summary = { enabled: 0, connected: 0, connecting: 0, degraded: 0, toolCount: 0 };
    if (!this.enabled) return summary;
    for (const server of this.config.servers) {
      if (!server.enabled) continue;
      summary.enabled += 1;
      const runtime = this.runtimes.get(server.name);
      if (runtime === undefined) continue;
      if (runtime.state === 'connected') summary.connected += 1;
      if (runtime.state === 'connecting') summary.connecting += 1;
      if (runtime.state === 'degraded') summary.degraded += 1;
      summary.toolCount += runtime.tools.length;
    }
    return summary;
  }

  /** 手动刷新：重置退避 → 重连 + 重发现；未知 server 返回 undefined。 */
  async refresh(name: string): Promise<McpServerStatusView | undefined> {
    const server = this.serverConfig(name);
    if (server === undefined) return undefined;
    const runtime = this.ensureRuntime(name);
    runtime.attempts = 0;
    runtime.nextRetryAt = 0;
    await this.teardown(name);
    if (this.enabled && server.enabled) {
      await this.connectServer(name).catch(() => {
        // 失败已折叠进 runtime.state=degraded（视图可见），不外抛
      });
    }
    return this.viewOf(this.serverConfig(name) ?? server);
  }

  // ─── 增删改（写配置中心 mcp.servers：config_history 留痕，订阅即热生效） ───
  // 与 tool-registry 写 tools.switchOverrides 同一写法：配置文件提供了 mcp.servers 时拒写（400 指路改文件）。

  /** 新增（POST）；校验失败 / 重名抛 AdminValidationError。加完即按 enabled 连接（订阅里的 syncServers）。 */
  addServer(input: unknown): McpServerStatusView {
    this.assertServersWritable();
    const entry = createServerEntry(input);
    if (this.serverConfig(entry.name) !== undefined) {
      throw toAdminValidationError(new Error(`server「${entry.name}」已存在（改它用 PUT / PATCH）`), 'MCP 服务校验失败');
    }
    this.writeServers([...this.config.servers, entry]);
    return this.viewOf(this.serverConfig(entry.name) ?? entry);
  }

  /** 整条更新（PUT）；未知 server 返回 undefined。authHeader / env 按「不变」语义合并（见 server-entry.ts）。 */
  updateServer(name: string, input: unknown): McpServerStatusView | undefined {
    this.assertServersWritable();
    const previous = this.serverConfig(name);
    if (previous === undefined) return undefined;
    return this.replaceServer(previous, updateServerEntry(previous, input));
  }

  /** 局部修改（PATCH：启停 / 显示名 / 鉴权头），其余字段原样保留；未知 server 返回 undefined。 */
  patchServer(name: string, input: unknown): McpServerStatusView | undefined {
    this.assertServersWritable();
    const previous = this.serverConfig(name);
    if (previous === undefined) return undefined;
    return this.replaceServer(previous, patchServerEntry(previous, input));
  }

  /**
   * 删除（连带断开、注销其工具——订阅里的 syncServers 对账）；未知 server 返回 false。
   * 随后剪掉别处按工具名留下的残留（三层开关覆盖 / 各档位前台直调名单），见 pruneToolReferences。
   */
  removeServer(name: string): boolean {
    this.assertServersWritable();
    if (this.serverConfig(name) === undefined) return false;
    const remaining = this.config.servers.filter((server) => server.name !== name);
    this.writeServers(remaining);
    this.pruneToolReferences(name, remaining);
    return true;
  }

  private assertServersWritable(): void {
    assertNotFileProvided(this.ctx.configCenter, this.configSpec, ['servers']);
  }

  /**
   * 删掉 server 后剪残留：tools.switchOverrides 的键、interaction.profiles 各档位 frontendTools 里它的工具名
   * （mcp_<消毒后的 server 名>_*，判定见 removedServerToolMatcher）。走配置中心 set（config_history 留痕，订阅热生效），
   * 没有可剪的不写；某个键由配置文件提供（不可写）就跳过并 warn 一次（指路改文件），绝不让删除失败。
   */
  private pruneToolReferences(removed: string, remaining: readonly McpServerEntry[]): void {
    const registeredByRemaining = new Set(
      remaining.flatMap((server) => this.runtimes.get(server.name)?.registeredNames ?? []),
    );
    const owned = removedServerToolMatcher(
      removed,
      remaining.map((server) => server.name),
      registeredByRemaining,
    );
    this.pruneConfigKey(removed, TOOL_LAYER_NAMESPACE, TOOL_LAYER_SWITCH_KEY, (value) => pruneSwitchOverrides(value, owned));
    this.pruneConfigKey(removed, INTERACTION_NAMESPACE, INTERACTION_PROFILES_KEY, (value) => pruneProfileFrontendTools(value, owned));
  }

  /** 读 → 剪 → 写单个配置键（prune 返回 undefined = 无可剪）；配置文件提供的键只 warn 不写。 */
  private pruneConfigKey(removed: string, namespace: string, key: string, prune: (value: unknown) => unknown): void {
    const center = this.ctx.configCenter;
    if (center.hasFile(namespace, key)) {
      if (prune(center.getFile(namespace, key)) !== undefined) {
        this.ctx.logger?.warn?.(
          'mcp server %s 已删除，但 %s.%s 由配置文件 %s 提供（不可写），其中该 server 的工具名未清理，请改文件删除',
          removed,
          namespace,
          key,
          center.fileSourceOf(namespace, key) ?? center.configFile ?? '',
        );
      }
      return;
    }
    if (!center.hasDb(namespace, key)) return;
    const next = prune(center.getDb(namespace, key));
    if (next !== undefined) center.set(namespace, key, next);
  }

  /** 整组回写（再过一遍 schema：与配置中心 PUT /config/mcp 同口径，坏值绝不落库）。 */
  private writeServers(servers: McpServerEntry[]): void {
    const parsed = z.array(mcpServerEntrySchema).safeParse(servers);
    if (!parsed.success) throw toAdminValidationError(parsed.error, 'MCP 服务校验失败');
    this.ctx.configCenter.set(this.configSpec.namespace, 'servers', parsed.data);
  }

  /**
   * 原位替换一条并处理热生效：启停交给订阅里的 syncServers 对账；仍在线的 server 改了连接参数 → 重置退避并重连；
   * 只改显示名 → 按已发现的工具重注册（描述前缀 [MCP·显示名] 跟着变），不重连。
   */
  private replaceServer(previous: McpServerEntry, next: McpServerEntry): McpServerStatusView {
    this.writeServers(this.config.servers.map((server) => (server.name === previous.name ? next : server)));
    const current = this.serverConfig(next.name) ?? next;
    if (this.enabled && previous.enabled && current.enabled) {
      const runtime = this.runtimes.get(current.name);
      if (connectionChanged(previous, current)) {
        void this.reconnect(current.name);
      } else if (previous.label !== current.label && runtime?.discovered !== undefined && runtime.registeredNames.length > 0) {
        this.registerTools(current, runtime.discovered);
      }
    }
    return this.viewOf(current);
  }

  /** 连接参数变了：先等在途连接收尾（它用的是旧参数），再重置退避、断开并按新参数重连（失败折叠为 degraded）。 */
  private async reconnect(name: string): Promise<void> {
    await this.runtimes.get(name)?.connectPromise?.catch(() => {});
    await this.refresh(name).catch(() => {});
  }

  // ─── 生命周期 ─────────────────────────────────────────────

  /** 配置与运行时对账：该连的连、该断的断、删掉的清。 */
  private async syncServers(): Promise<void> {
    const configured = new Set(this.config.servers.map((server) => server.name));
    for (const name of [...this.runtimes.keys()]) {
      if (!configured.has(name)) {
        await this.teardown(name);
        this.runtimes.delete(name);
      }
    }
    for (const server of this.config.servers) {
      const runtime = this.ensureRuntime(server.name);
      const shouldRun = this.enabled && server.enabled;
      if (!shouldRun) {
        if (runtime.client !== null || runtime.registeredNames.length > 0 || runtime.state !== 'idle') {
          await this.teardown(server.name);
        }
        continue;
      }
      if (runtime.state === 'idle' || (runtime.state === 'degraded' && Date.now() >= runtime.nextRetryAt)) {
        // 并发预热互不拦截（单 server 失败折叠为自身 degraded）
        void this.connectServer(server.name).catch(() => {});
      }
    }
  }

  /** 连接 + 工具发现（同 server 并发合流；失败折叠为 degraded + 退避）。 */
  private connectServer(name: string): Promise<void> {
    const runtime = this.ensureRuntime(name);
    if (runtime.connectPromise !== undefined) return runtime.connectPromise;
    runtime.connectPromise = this.doConnect(name).finally(() => {
      runtime.connectPromise = undefined;
    });
    return runtime.connectPromise;
  }

  private async doConnect(name: string): Promise<void> {
    const server = this.serverConfig(name);
    const runtime = this.ensureRuntime(name);
    if (server === undefined || !this.enabled || !server.enabled) return;
    runtime.state = 'connecting';
    const client = new Client({ name: 'cpm-harness', version: '0.1.0' });
    try {
      // stdio 型不下发鉴权头（统一 Token 只给 HTTP 型 server）
      const transport = this.createTransport(server, isStdioServer(server) ? {} : this.buildHeaders(server));
      await withTimeout(
        client.connect(transport, { timeout: MCP_LIST_TOOLS_TIMEOUT_MS }),
        MCP_LIST_TOOLS_TIMEOUT_MS,
        `连接超时（${MCP_LIST_TOOLS_TIMEOUT_MS}ms）`,
      );
      const result = await withTimeout(
        client.listTools(undefined, { timeout: MCP_LIST_TOOLS_TIMEOUT_MS }),
        MCP_LIST_TOOLS_TIMEOUT_MS,
        `工具发现超时（${MCP_LIST_TOOLS_TIMEOUT_MS}ms）`,
      );
      // 断连折叠为 degraded（保留已注册工具面：下次调用惰性重连）
      client.onclose = () => this.onDisconnected(name, '连接断开');
      runtime.client = client;
      runtime.state = 'connected';
      runtime.attempts = 0;
      runtime.nextRetryAt = 0;
      runtime.connectedAt = Date.now();
      delete runtime.lastError;
      // 连接期间显示名可能被改过（PATCH / PUT）：按此刻的配置注册，描述前缀不落后
      this.registerTools(this.serverConfig(name) ?? server, result.tools ?? []);
    } catch (error) {
      await client.close().catch(() => {});
      runtime.client = null;
      runtime.state = 'degraded';
      runtime.lastError = summarizeConnectError(error);
      runtime.attempts += 1;
      runtime.nextRetryAt = Date.now() + Math.min(MCP_RETRY_BASE_MS * 2 ** (runtime.attempts - 1), MCP_RETRY_MAX_MS);
      this.ctx.logger?.warn?.('mcp server %s degraded: %s', name, String(error instanceof Error ? error.message : error).slice(0, 2000));
    }
  }

  /** 断连回调：不立即重连（节制），已注册工具保留，下次调用惰性重连。 */
  private onDisconnected(name: string, reason: string): void {
    const runtime = this.runtimes.get(name);
    if (runtime === undefined || runtime.state !== 'connected') return;
    runtime.client = null;
    runtime.state = 'degraded';
    runtime.lastError = reason;
    runtime.nextRetryAt = 0; // 断连不算失败退避：下次调用立即可重连
  }

  /** 断开并注销工具面（停用/删除/插件停用/刷新前置）。 */
  private async teardown(name: string): Promise<void> {
    const runtime = this.runtimes.get(name);
    if (runtime === undefined) return;
    const client = runtime.client;
    runtime.client = null;
    if (client !== null) {
      client.onclose = undefined;
      await client.close().catch(() => {});
    }
    for (const toolName of runtime.registeredNames) {
      this.ctx.brain?.toolExecutor.unregister(toolName);
    }
    runtime.registeredNames = [];
    runtime.tools = [];
    runtime.state = 'idle';
  }

  private async disconnectAll(): Promise<void> {
    for (const name of [...this.runtimes.keys()]) await this.teardown(name);
  }

  // ─── 工具注册与执行 ────────────────────────────────────────

  private registerTools(
    server: McpServerEntry,
    tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>,
  ): void {
    const runtime = this.ensureRuntime(server.name);
    // 重发现先注销旧面（工具集可能变化）
    for (const toolName of runtime.registeredNames) {
      this.ctx.brain?.toolExecutor.unregister(toolName);
    }
    runtime.registeredNames = [];
    runtime.tools = [];
    const center = this;
    const deferred = resolveMcpToolsDeferred(this.ctx.configCenter);
    runtime.registeredDeferred = deferred;
    runtime.discovered = tools;
    for (const tool of tools) {
      const registeredName = `${mcpToolNamePrefix(server.name)}${sanitizeToolName(tool.name)}`;
      runtime.tools.push({
        name: tool.name,
        registeredName,
        description: tool.description ?? '',
      });
      if (this.ctx.brain === undefined) continue;
      this.ctx.brain.toolExecutor.register({
        definition: {
          type: 'function',
          function: {
            name: registeredName,
            description: `[MCP·${server.label}] ${tool.description ?? tool.name}`,
            parameters: tool.inputSchema ?? { type: 'object', properties: {} },
          },
        },
        // 按需装载（brain-tools.mcpToolsDeferred，默认开）：不随每轮 chat 下发 schema，只进 find_tools 索引——
        // 10-09 实测 13 个 server 115 个工具 ≈ 8 万 token，每轮全发会撑爆 8k 上下文的任务模型
        deferred,
        // 来源元数据（GET /tools/brain 的 mcpServer / mcpTool）：server 名原文 + 原始工具名，别从消毒后的工具名反解
        mcp: { server: server.name, tool: tool.name },
        execute: (args, context) => center.executeTool(server.name, tool.name, args, context.taskId, context.signal),
      }, 'mcp');
      runtime.registeredNames.push(registeredName);
    }
  }

  /**
   * 工具执行：惰性（重）连 → callTool → 大结果落工件；失败折叠为回填消息。
   * signal：任务停止 / 前台放弃时中断在途 callTool（SDK 发 notifications/cancelled 并立即 reject）。
   */
  async executeTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<BrainToolResult> {
    if (!this.enabled) return { spoken: `[MCP 已停用] ${this.disabledNoticeText()}` };
    const server = this.serverConfig(serverName);
    if (server === undefined || !server.enabled) {
      return { spoken: `[MCP 服务已停用] server ${serverName} 未启用，无法调用 ${toolName}。` };
    }
    try {
      signal?.throwIfAborted();
      const client = await this.ensureConnected(serverName);
      const result = (await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: MCP_CALL_TIMEOUT_MS,
        ...(signal !== undefined ? { signal } : {}),
      })) as { content?: unknown; isError?: boolean };
      const text = flattenContent(result.content);
      if (result.isError === true) {
        return { spoken: `[工具失败] mcp ${serverName}/${toolName}：${text !== '' ? text : '（server 未给出原因）'}` };
      }
      const spoken = text !== '' ? text : '(无内容)';
      // 口播截断 ≤2048B 由 BrainToolExecutor 统一施加；大结果全文落工件供卡片引用
      let artifactRef: string | undefined;
      if (this.ctx.memory !== undefined && Buffer.byteLength(spoken, 'utf8') > TOOL_RESULT_MAX_BYTES) {
        const item = this.ctx.memory.l2Append({
          taskId,
          kind: 'artifact',
          title: `mcp ${serverName}/${toolName} 结果`.slice(0, 80),
          body: spoken,
        });
        artifactRef = item.id;
      }
      return { spoken, ...(artifactRef !== undefined ? { artifactRef } : {}) };
    } catch (error) {
      if (signal?.aborted === true) throw error; // 取消不是失败：交给执行器折叠为 [已取消]
      return {
        spoken: `[工具失败] mcp ${serverName}/${toolName}：${String(error instanceof Error ? error.message : error).slice(0, 200)}`,
      };
    }
  }

  /** 惰性连接：已连直取；降级且退避未到点直接说明；否则（重）连。 */
  private async ensureConnected(name: string): Promise<Client> {
    const runtime = this.ensureRuntime(name);
    if (runtime.state === 'connected' && runtime.client !== null) return runtime.client;
    if (runtime.connectPromise === undefined && runtime.state === 'degraded' && Date.now() < runtime.nextRetryAt) {
      const waitSeconds = Math.ceil((runtime.nextRetryAt - Date.now()) / 1000);
      throw new Error(`server 降级中（${runtime.lastError ?? '连接失败'}），约 ${waitSeconds}s 后自动重试或手动刷新`);
    }
    await this.connectServer(name);
    if (runtime.state !== 'connected' || runtime.client === null) {
      throw new Error(runtime.lastError ?? '连接失败');
    }
    return runtime.client;
  }

  // ─── 内部工具 ─────────────────────────────────────────────

  private serverConfig(name: string): McpServerEntry | undefined {
    return this.config.servers.find((server) => server.name === name);
  }

  private ensureRuntime(name: string): ServerRuntime {
    let runtime = this.runtimes.get(name);
    if (runtime === undefined) {
      runtime = { client: null, state: 'idle', tools: [], registeredNames: [], attempts: 0, nextRetryAt: 0 };
      this.runtimes.set(name, runtime);
    }
    return runtime;
  }

  /**
   * HTTP 型 server 的鉴权头：server 级 authHeader 原文优先，缺省统一 Bearer Token
   * （mcp.apiKey，配置文件 > 配置中心 > 环境变量 MCP_API_KEY，现取热生效）；都没有则不带鉴权头。
   */
  private buildHeaders(server: McpServerEntry): Record<string, string> {
    if (server.authHeader !== undefined && server.authHeader.trim() !== '') {
      return { Authorization: server.authHeader.trim() };
    }
    const token = resolveSecret(this.ctx.configCenter, mcpConfigSpec.namespace, 'apiKey', ENV_MCP_API_KEY);
    return token !== undefined ? { Authorization: `Bearer ${token}` } : {};
  }

  /** disabledNotice 是 protected；工具回填需要文案，这里转一手。 */
  private disabledNoticeText(): string {
    return this.disabledResult().notice;
  }

  private viewOf(server: McpServerEntry): McpServerStatusView {
    const runtime = this.runtimes.get(server.name);
    const state: McpServerState = !this.enabled || !server.enabled ? 'disabled' : (runtime?.state ?? 'idle');
    return {
      name: server.name,
      label: server.label,
      url: server.url,
      // stdio 型的启动命令随视图回传：界面展示 + 启停回写配置时原样带回（缺了会被 schema 拒写）
      ...(server.command !== undefined ? { command: server.command } : {}),
      ...(server.args !== undefined ? { args: [...server.args] } : {}),
      enabled: server.enabled,
      // 密钥不回显：鉴权头只说配没配（原文会随 GET 发到浏览器）；env 只回键名
      authHeaderSet: server.authHeader !== undefined && server.authHeader.trim() !== '',
      ...(server.env !== undefined && Object.keys(server.env).length > 0 ? { envKeys: Object.keys(server.env) } : {}),
      state,
      // 停用的 server 不报工具（刚停用时异步断开还没收尾，工具清单马上就清空——视图不留过渡态）
      toolCount: state === 'disabled' ? 0 : (runtime?.tools.length ?? 0),
      tools: state === 'disabled' ? [] : (runtime?.tools ?? []),
      ...(runtime?.lastError !== undefined ? { lastError: runtime.lastError } : {}),
      ...(runtime?.connectedAt !== undefined ? { connectedAt: runtime.connectedAt } : {}),
    };
  }
}

/** admin-server MCP 网关（与 createTopologyGateway 同一模式）。 */
export function createMcpGateway(center: McpCenter): McpGateway {
  return {
    listServers: () => center.listServers(),
    refresh: (name) => center.refresh(name),
    addServer: (input) => center.addServer(input),
    updateServer: (name, input) => center.updateServer(name, input),
    patchServer: (name, input) => center.patchServer(name, input),
    removeServer: (name) => center.removeServer(name),
  };
}

export const name = 'mcp';
/** brain/memory 为可选依赖：缺席时工具不注册/工件不落（状态面照常可查）。 */
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  brain: { required: false },
  memory: { required: false },
};

export function apply(ctx: Context, config: McpPluginConfig = {}): void {
  ctx.provide('mcp', new McpCenter(ctx, config));
}
