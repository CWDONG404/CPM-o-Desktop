/**
 * MCP（Model Context Protocol）服务接入共享类型。
 *
 * McpGateway 是「工具管理页 MCP 服务区块」与 REST 的数据源：core 侧 mcp 插件
 * 维护各 server 连接态与已发现工具面（惰性连接 + 降级隔离），admin-server 经
 * GET /api/v1/mcp/servers 暴露状态、POST /api/v1/mcp/servers/:name/refresh
 * 触发重连与重发现。server 启停走配置中心 'mcp'.servers（热生效），不在此网关。
 */

/**
 * 单 server 连接态：
 * - disabled   配置未启用（enabled=false 或插件级 mcp.enabled=false）
 * - idle       已启用但尚未连接（惰性连接：等预热/首次触发/手动刷新）
 * - connecting 连接与工具发现进行中
 * - connected  已连接，工具已注册进大脑工具面
 * - degraded   连接/发现失败（指数退避后重试；不拦其他 server）
 */
export type McpServerState = 'disabled' | 'idle' | 'connecting' | 'connected' | 'degraded';

/** 已发现的 MCP 工具（registeredName = 注册进大脑工具面的 mcp_<server>_<tool>）。 */
export interface McpToolView {
  /** MCP server 侧原始工具名。 */
  name: string;
  /** 大脑工具面注册名（mcp_<server>_<tool>，已消毒为 [a-z0-9_]）。 */
  registeredName: string;
  description: string;
}

/** server 状态视图（GET /api/v1/mcp/servers 行；含配置字段以便界面回写启停）。 */
export interface McpServerStatusView {
  name: string;
  label: string;
  /** HTTP 型端点（stdio 型为空串，见 command）。 */
  url: string;
  /** stdio 型启动命令（配置字段回显；有它即 stdio 型，url 不生效）。 */
  command?: string;
  /** stdio 型启动参数（配置字段回显）。 */
  args?: string[];
  enabled: boolean;
  /**
   * @deprecated 2026-10-15 起不再回显鉴权头原文（安全：GET 会把各家密钥发到浏览器）；读 authHeaderSet。
   * 字段只为兼容旧前端保留类型，core 不再填它。
   */
  authHeader?: string;
  /** 是否配置了本 server 独立的 Authorization 头（HTTP 型；未配则用可选的统一 Bearer Token mcp.apiKey）。 */
  authHeaderSet?: boolean;
  /** stdio 型子进程额外环境变量的键名（值永不回显；没配则缺省）。 */
  envKeys?: string[];
  state: McpServerState;
  toolCount: number;
  tools: McpToolView[];
  /** 最近一次连接/发现失败原因（degraded 时可展示）。 */
  lastError?: string;
  /** 最近成功连接时刻（epoch ms）。 */
  connectedAt?: number;
}

/**
 * 新增 / 整条更新一个 server 的入参（POST /api/v1/mcp/servers、PUT /api/v1/mcp/servers/:name）。
 * 传输二选一：HTTP 型填 url；stdio 型填 command（+ args / env）。改名不支持（删了重加）。
 */
export interface McpServerInput {
  /** server 标识：小写字母开头的 [a-z0-9-]，≤64 字符（进工具名前缀 mcp_<name>_*）。PUT 时可省略，省略或须与路径一致。 */
  name: string;
  /** 显示名（缺省用 name）。 */
  label?: string;
  url?: string;
  command?: string;
  args?: string[];
  /** POST 缺省 true（加完即连）；PUT 缺省沿用原值。 */
  enabled?: boolean;
  /** 独立鉴权头原文：undefined = 不变（POST 即不设）；'' = 清除（回退统一 Token）；其它 = 设为该值。 */
  authHeader?: string;
  /**
   * stdio 子进程额外环境变量：undefined = 不变（POST 即不设）；对象 = 整体替换——
   * 值为 null 表示「沿用已存的值」（只对已存在的键有效，界面不回显密钥时用它保留原值）。
   */
  env?: Record<string, string | null>;
}

/** 局部修改（PATCH /api/v1/mcp/servers/:name）：启停 / 改显示名 / 改鉴权头（语义同 McpServerInput）。 */
export interface McpServerPatch {
  enabled?: boolean;
  label?: string;
  authHeader?: string;
}

/** admin-server 面向 MCP 中心的网关（由 @cpmo/core mcp 插件实现并注入）。 */
export interface McpGateway {
  /** 全部 server 状态（配置顺序）。 */
  listServers(): McpServerStatusView[];
  /** 重连 + 重发现（重置退避）；未知 server 返回 undefined。 */
  refresh(name: string): Promise<McpServerStatusView | undefined>;
  /**
   * 以下写方法落配置中心 'mcp'.servers（热生效、config_history 留痕）；mcp.servers 由配置文件提供时抛错（路由回 400）。
   * 可选：旧构建的 core 没有它们，路由回 503 指路重启。
   */
  /** 新增；校验失败 / 重名抛错。 */
  addServer?(input: unknown): McpServerStatusView;
  /** 整条更新；未知 server 返回 undefined。 */
  updateServer?(name: string, input: unknown): McpServerStatusView | undefined;
  /** 局部修改；未知 server 返回 undefined。 */
  patchServer?(name: string, input: unknown): McpServerStatusView | undefined;
  /** 删除（连带断开、注销其工具）；未知 server 返回 false。 */
  removeServer?(name: string): boolean;
}
