/**
 * agent-runner 桥接层统一出口（与具体 CLI 无关）：
 * - MCP 桥：AgentMcpBridge（loopback Streamable HTTP，ask_user / report_progress / 可选额外工具）；
 * - MCP 注入：各 CLI 的配置生成纯函数（claude / codex / codex-acp / opencode / grok / dsh / ACP mcpServers）；
 * - ACP：命令表与启动计划（planAcpLaunch）、驱动（runAcpAgent）、握手探测（probeAcpAgent）、客户端（AcpClient）。
 * 只依赖 ../types 的共享契约；进程启动经注入的 AgentSpawn（childProcessSpawn 为现成实现）。
 */
export {
  AgentMcpBridge,
  MCP_BRIDGE_ASK_SAFETY_TIMEOUT_MS,
  MCP_BRIDGE_PATH,
  MCP_BRIDGE_SERVER_NAME,
  type McpBridgeOptions,
  type McpBridgeRegisterOptions,
  type McpBridgeRegistration,
} from './mcp-bridge';
export {
  ANSWER_CANCELLED_TEXT,
  ANSWER_DEFERRED_TEXT,
  ASK_USER_TOOL_NAME,
  REPORT_PROGRESS_TOOL_NAME,
  formatAnswer,
  type McpBridgeExtraTool,
  type McpToolInputSchema,
  type McpToolResult,
} from './mcp-tools';
export {
  DSH_PRIVACY_PATCH_YAML,
  MCP_BRIDGE_TOKEN_ENV,
  MCP_BRIDGE_TOKEN_ENV_LEGACY,
  MCP_BRIDGE_TOOL_TIMEOUT_SEC,
  acpMcpServers,
  claudeMcpConfigJson,
  claudeMcpInjection,
  codexAcpMcpInjection,
  codexMcpInjection,
  codexMcpServerConfig,
  dshMcpPatchYaml,
  dshPatchInjection,
  endpointFromRegistration,
  grokMcpToml,
  mcpBridgeTokenEnv,
  mergeConfig,
  opencodeMcpInjection,
  opencodeMcpServerConfig,
  type CliMcpInjection,
  type McpBridgeEndpoint,
} from './mcp-config';
export {
  ACP_AGENT_COMMANDS,
  CLAUDE_ACP_ADAPTER,
  CODEX_ACP_ADAPTER,
  isAcpAgentProfile,
  planAcpLaunch,
  type AcpAgentCommand,
  type AcpAgentProfile,
  type AcpLaunchOptions,
  type AcpLaunchPlan,
  type AcpMcpInjectionMode,
} from './acp-commands';
export { runAcpAgent, type AcpLaunch, type AcpRunOptions, type AcpRunResult, type AcpRunTimeouts } from './acp-driver';
export { probeAcpAgent, type AcpProbeResult } from './acp-probe';
export { childProcessSpawn, type AgentProcess, type AgentSpawn } from './acp-spawn';
export { AcpClient, type AcpClientOptions, type AcpTurnResult } from './acp-client';
export type { AcpAgentCapabilities, AcpImplementation, AcpMcpServer } from './acp-types';
