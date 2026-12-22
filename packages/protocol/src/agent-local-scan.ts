/**
 * 本机 CLI 子智能体进程扫描（大脑工具 scan_local_agents / agent_status 的「本机其它进程」一节 /
 * admin-server 的 GET /agent-runner/local-processes 共用这一套形状，AgentRunnerGateway.scanLocal）。
 *
 * 口径：agent_status 的「运行中」只数 CPM-o Desktop 自己经 run_agent 派出的子智能体；用户在 Claude 桌面应用、终端、
 * ChatGPT 应用里自己开的 Claude Code / Codex 会话不经 CPM-o Desktop，也不走 ACP（ACP 是客户端发起的协议，没有「列会话」），
 * 只能靠本机进程表 + 各 CLI 自己落盘的会话登记来认——这里就是那份结果：只能看、不能从 CPM-o Desktop 停。
 */

/** 进程种类：desktop-session=桌面应用（Claude 桌面版等）开的会话进程；cli=终端等起的命令行进程；
 *  desktop-service=桌面应用内置的常驻服务进程（ChatGPT 应用的 Codex app-server：任务在它内部的线程里跑，进程层面看不到单个任务）；
 *  adapter=ACP 适配器进程（claude-agent-acp / codex-acp）。 */
export type LocalAgentProcessKind = 'desktop-session' | 'cli' | 'desktop-service' | 'adapter';

/** 忙闲：busy=正在执行（会话登记说忙 / 会话记录里有未结束的回合 / CPU 明显占用）；idle=开着但没在跑；unknown=看不出。 */
export type LocalAgentActivity = 'busy' | 'idle' | 'unknown';

export interface LocalAgentProcess {
  pid: number;
  kind: LocalAgentProcessKind;
  activity: LocalAgentActivity;
  /** 忙闲判定依据的一句话（「会话登记：忙碌，12 秒前更新」「按 CPU 占用推断」…）。 */
  activityBasis: string;
  /** 会话标题（Claude Code 的会话登记里有；别的 CLI 没有）。 */
  title?: string;
  /** 会话 id（Claude Code 会话登记 / Codex 会话记录）。 */
  sessionId?: string;
  cwd?: string;
  /** 进程启动时刻（ms）。 */
  startedAt?: number;
  elapsedMs: number;
  cpuPercent: number;
  /** 宿主：Claude 桌面应用 / ChatGPT 应用 / 终端 / VS Code…（按父进程链推断）。 */
  host?: string;
  /** 桌面服务进程：按会话记录推断的线程数（running=有未结束回合的；recent=最近 24 小时内有记录的）。 */
  threads?: { running: number; recent: number };
  /** 补充说明（如 Codex CLI 对应的会话记录是哪一条）。 */
  note?: string;
}

export interface LocalAgentProfileScan {
  /** 档位名 / 展示名（与 agent_status 同口径）。 */
  name: string;
  label: string;
  enabled: boolean;
  /** 本次是否扫了这个档位（未启用且没要求含未启用的档位 → false，processes 为空）。 */
  scanned: boolean;
  processes: LocalAgentProcess[];
  busy: number;
  idle: number;
  unknown: number;
  /** 超出 limit 没列出的个数。 */
  omitted: number;
  /** 该档位的补充说明（会话记录里有进行中但对不上进程的会话等）。 */
  notes: string[];
}

export interface LocalAgentScan {
  generatedAt: number;
  profiles: LocalAgentProfileScan[];
  /** CPM-o Desktop 自己派出的子智能体进程数（agent_status 的运行列表已经有它们，这里只计数、不重复列）。 */
  ownProcesses: number;
  /** 数据来源（原样写给模型 / 界面，别让它说成「通过 ACP 查」）。 */
  sources: string[];
  /** 扫描过程中遇到的问题（ps 不可用、会话登记读不了…）。 */
  problems: string[];
}

export interface LocalAgentScanOptions {
  /** 只扫这个档位（档位名）。 */
  profile?: string;
  /** 连未启用的档位一起扫（缺省只扫启用的）。 */
  includeDisabled?: boolean;
  /** 每个档位最多列几个进程（缺省 20，上限 50；忙碌的排前面）。 */
  limit?: number;
}
