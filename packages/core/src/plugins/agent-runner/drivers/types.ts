/**
 * 三方 CLI 子智能体驱动接口（每个 CLI 一个驱动文件，见 drivers/*.ts）。
 *
 * 驱动只做三件事：按「模式 / 权限策略 / 模型 / 续接 / MCP 注入」构造启动参数；把 CLI 的 stdout 逐行
 * 归一化为 AgentEvent；交互式驱动（claude 的 stream-json 双向控制协议）额外经 stdin 收发控制消息。
 * 进程（进程组、超时、取消）由 executor 负责；审批 / 提问的决策由 agent-runner 注入的 io.ask / io.authorize 负责；
 * ACP 模式走桥接层通用 ACP 驱动（bridge/acp-driver.ts），这里只声明能力位。
 */
import type { McpBridgeEndpoint } from '../bridge/mcp-config';
import type {
  AgentAnswer,
  AgentEvent,
  AgentPermissionAsk,
  AgentPermissionPolicy,
  AgentQuestion,
} from '../types';

/** 内置驱动（六个 CLI）+ generic（自定义可执行文件：任务正文收尾、宽松解析）。 */
export const AGENT_DRIVER_IDS = ['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh', 'generic'] as const;
export type AgentDriverId = (typeof AGENT_DRIVER_IDS)[number];

/** 运行模式：headless=一次性无头命令；interactive=原生双向控制协议（stdin 收发）；acp=Agent Client Protocol。 */
export const AGENT_MODES = ['headless', 'interactive', 'acp'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export type NativeAgentMode = Exclude<AgentMode, 'acp'>;

/** 子智能体提问的透传通道。 */
export type AgentQuestionChannel =
  /** CLI 原生提问工具经控制协议 / ACP 交给 CPM-o Desktop（如 Claude 的 AskUserQuestion）。 */
  | 'native'
  /** 只能经 CPM-o Desktop MCP 桥的 ask_user 工具。 */
  | 'mcp'
  /** 问不了。 */
  | 'none';

export interface AgentModeCapability {
  /** 审批能否逐项透传给 CPM-o Desktop（由我方按策略放行或问用户）。 */
  approvals: boolean;
  questions: AgentQuestionChannel;
  /** 能注入 CPM-o Desktop MCP 桥（ask_user / report_progress）。 */
  mcp: boolean;
  /** 一句话说明（就绪清单 / 文档 / run_agent 结果注记）。 */
  summary: string;
}

export interface AgentDriverInfo {
  id: AgentDriverId;
  /** 展示名（如 Claude Code）。 */
  label: string;
  /** 默认可执行文件。 */
  defaultBin: string;
  /** 版本探测参数（就绪清单用；带超时缓存）。 */
  versionArgs: string[];
  /** 安装提示（一行）。 */
  installHint: string;
  /** 档位未显式指定 mode 时的默认模式（acp 不可用时回退 fallbackMode）。 */
  defaultMode: AgentMode;
  fallbackMode: NativeAgentMode;
  /** 备选的原生适配模式（设置页档位卡上可切换；claude=interactive、codex=headless）。没有就不写。 */
  nativeAlternative?: NativeAgentMode;
  /** 各模式能力（缺席 = 该模式不支持）。 */
  modes: Partial<Record<AgentMode, AgentModeCapability>>;
}

export interface AgentLaunchFile {
  path: string;
  content: string;
  mode: number;
}

export interface AgentSessionInput {
  mode: NativeAgentMode;
  task: string;
  cwd: string;
  policy: AgentPermissionPolicy;
  model?: string;
  resumeSessionId?: string;
  extraArgs: readonly string[];
  /** 档位显式环境变量（驱动据此决定开关，如 openhands 的 --override-with-envs）。 */
  env: Readonly<Record<string, string>>;
  /** MCP 桥端点（undefined = 不注入）。 */
  mcp?: McpBridgeEndpoint;
  /** 本次运行的私有目录（0700；0600 配置文件写这里，运行结束删除）。 */
  configDir: string;
}

export interface AgentLaunchSpec {
  args: string[];
  /** args 中任务正文等不透明载荷的下标（执行策略不匹配、审计只留摘要）。 */
  payloadArgs: number[];
  /** 驱动追加的环境变量（MCP token、隐私开关等；覆盖档位 env）。 */
  env: Record<string, string>;
  /** 启动前写入（0600）、运行后删除的文件。 */
  files: AgentLaunchFile[];
  /** stdin 走 pipe。 */
  stdin: boolean;
  /** 启动后整段写入 stdin 并关闭（经 stdin 传任务正文的 headless CLI）。 */
  stdinText?: string;
  /** 降级 / 接入说明（进 run_agent 结果，如实告知能力边界）。 */
  notes: string[];
}

/** agent-runner 提供给会话的 IO（写 stdin、发事件、问用户、记日志）。 */
export interface AgentSessionIO {
  /** 写一行到 stdin（自动补换行）。进程已退出返回 false。 */
  writeLine(line: string): boolean;
  endInput(): void;
  emit(event: AgentEvent): void;
  /** 子智能体提问（等待期间超时计时暂停；signal = 单个请求被 CLI 撤回）。 */
  ask(question: AgentQuestion, signal?: AbortSignal): Promise<AgentAnswer>;
  /** 子智能体请求权限（按策略自动放行或问用户；等待期间超时计时暂停）。 */
  authorize(request: AgentPermissionAsk, signal?: AbortSignal): Promise<'allow' | 'deny'>;
  /** 写一条运行日志注记（.cpm-agent/<runId>.jsonl）。 */
  note(entry: Record<string, unknown>): void;
  /** 运行级取消信号（取消 / 超时 / 宿主关停时 abort）。 */
  readonly signal: AbortSignal;
}

export interface AgentSession {
  readonly launch: AgentLaunchSpec;
  /** 进程已启动（交互式驱动在此写握手与任务消息）。 */
  start?(io: AgentSessionIO): void;
  /** 一行 stdout（meta.truncatedChars>0 = 该行超过执行器单行上限、已截断，JSON 解析不了）。 */
  onStdout(line: string, io: AgentSessionIO, meta?: { truncatedChars: number }): void;
  /** 一行 stderr（缺省只进日志与错误诊断）。 */
  onStderr?(line: string, io: AgentSessionIO): void;
  /** 取消 / 超时：发信号之前的软停止（如经 stdin 发 interrupt）。 */
  interrupt?(io: AgentSessionIO): void;
  /** 进程结束、stdout 冲刷完毕：补发收尾事件。 */
  finish?(io: AgentSessionIO): void;
}

export interface AgentDriver extends AgentDriverInfo {
  /** 原生模式（headless / interactive）的一次运行。 */
  createSession(input: AgentSessionInput): AgentSession;
}
