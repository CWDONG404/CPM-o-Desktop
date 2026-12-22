/**
 * Coding 前台（O5 统一入口 → 本地 coding agent）：工作区、agent 会话、会话轮次与推送事件。
 *
 * - 工作区（CodingWorkspace）：用户登记的真实目录（git 仓库或普通文件夹）。隔离方式按工作区配置：
 *   direct = 直接在目录里跑（同一目录同时只跑一个会话）；worktree = 每个会话一个独立 git worktree。
 * - agent 会话（CodingSession）：一个 coding agent（claude / codex / dsh…）在某个工作区里的多轮对话；
 *   每轮对应一个后台任务（brain task），续接靠 agent 自己的会话号（providerSessionId）。
 * - 推送：管理 WS 帧 `coding.event`（会话 / 工作区变更）。
 */
import { z } from 'zod';

export const CODING_WORKSPACE_KINDS = ['git', 'folder'] as const;
export type CodingWorkspaceKind = (typeof CODING_WORKSPACE_KINDS)[number];

export const CODING_ISOLATION_MODES = ['direct', 'worktree'] as const;
export type CodingIsolationMode = (typeof CODING_ISOLATION_MODES)[number];

/** coding 前台的权限档（auto = 只问高风险，coding 前台默认；其余三档同全局 permission.tier）。 */
export const CODING_PERMISSION_TIERS = ['cautious', 'standard', 'auto', 'hands-off'] as const;

export interface CodingWorkspace {
  id: string;
  name: string;
  /** 口语别名（语音点名工作区用；名字本身不必重复写）。 */
  aliases: string[];
  /** 绝对路径（登记时取真实路径）。 */
  path: string;
  kind: CodingWorkspaceKind;
  /** 默认 agent 档位（缺省跟随 agent-runner.defaultProfile）。 */
  defaultProfile?: string;
  isolation: CodingIsolationMode;
  /** 覆盖全局权限档位（缺省跟随「设置 › 权限」）。 */
  permissionTier?: (typeof CODING_PERMISSION_TIERS)[number];
  createdAt: number;
  updatedAt: number;
  /** 目录当前是否还在（列表时现查）。 */
  missing?: boolean;
}

const workspaceAliasSchema = z.string().trim().min(1).max(40);

export const codingWorkspaceCreateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  path: z.string().trim().min(1).max(1024),
  aliases: z.array(workspaceAliasSchema).max(12).optional(),
  defaultProfile: z.string().trim().min(1).max(40).optional(),
  isolation: z.enum(CODING_ISOLATION_MODES).optional(),
  permissionTier: z.enum(CODING_PERMISSION_TIERS).optional(),
});
export type CodingWorkspaceCreate = z.infer<typeof codingWorkspaceCreateSchema>;

export const codingWorkspaceUpdateSchema = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  aliases: z.array(workspaceAliasSchema).max(12).optional(),
  /** null = 清除（跟随全局默认）。 */
  defaultProfile: z.string().trim().min(1).max(40).nullable().optional(),
  isolation: z.enum(CODING_ISOLATION_MODES).optional(),
  permissionTier: z.enum(CODING_PERMISSION_TIERS).nullable().optional(),
});
export type CodingWorkspaceUpdate = z.infer<typeof codingWorkspaceUpdateSchema>;

/** 普通文件夹初始化成 git 仓库（POST /coding/workspaces/:id/git-init）；worktree=true 时同时切到 worktree 隔离。 */
export const codingWorkspaceGitInitSchema = z.object({ worktree: z.boolean().optional() });
export type CodingWorkspaceGitInit = z.infer<typeof codingWorkspaceGitInitSchema>;

/**
 * 会话状态：
 * working=有一轮正在跑；needs_you=正在等你回答 / 批准；idle=上一轮已结束、可继续追问；
 * failed=上一轮失败（仍可追问）；closed=用户关掉的会话（不再自动续接）。
 */
export const CODING_SESSION_STATUSES = ['working', 'needs_you', 'idle', 'failed', 'closed'] as const;
export type CodingSessionStatus = (typeof CODING_SESSION_STATUSES)[number];

/** Agent 会话的状态（同 CodingSessionStatus，没有 closed：关的是整个 Coding 会话）。 */
export const CODING_AGENT_SESSION_STATUSES = ['idle', 'working', 'needs_you', 'failed'] as const;
export type CodingAgentSessionStatus = (typeof CODING_AGENT_SESSION_STATUSES)[number];

/**
 * Coding 会话里的一个 Agent 会话（2026-12-08 架构：Coding 会话 = 一件事 + 一个工作目录；里面的 Agent 会话一个接一个干，
 * 同种 agent 可以有多个——「新开一个 CC」从头来，之前的保留）。各自续接自己的 agent 会话号；新开的不带上下文，只附交接说明。
 */
export interface CodingAgentSession {
  id: string;
  /** 所属 Coding 会话。 */
  sessionId: string;
  profile: string;
  /** 展示名：同种 agent 在这个会话里不止一个时带序号（「Claude Code #2」）。 */
  label: string;
  /** 同种 agent 在这个会话里的序号（1 起）。 */
  ordinal: number;
  /** agent 自己的会话号（跑完第一轮才有）：续接 / 终端接手用。 */
  providerSessionId?: string;
  status: CodingAgentSessionStatus;
  /** 它最近一轮的口播摘要。 */
  lastSummary?: string;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodingSession {
  id: string;
  /** 所在工作区；没登记任何工作区时跑在临时目录（scratch），此时为空。 */
  workspaceId?: string;
  workspaceName?: string;
  /**
   * 当前 agent（claude / codex / dsh…）与展示名：最近一轮用的、或新建时选的。一个会话可以中途换 agent
   * （「把刚才这个交给 Claude Code 再做一下」），下一轮由新 agent 接手，之前各轮的任务与结果作为交接附给它。
   */
  profile: string;
  profileLabel: string;
  /** 这个会话里用过的 agent（当前的在前）。 */
  agents: string[];
  /** 各 agent 自己的会话号（profile → 这种 agent 最近一个 Agent 会话的会话号）。兼容字段，新代码看 agentSessionList。 */
  agentSessions?: Record<string, string>;
  /** 这个会话里的 Agent 会话（按创建先后）。 */
  agentSessionList: CodingAgentSession[];
  /** 当前接着做的 Agent 会话（profile / providerSessionId 是它的）。 */
  currentAgentSessionId?: string;
  /** agent 实际工作目录（direct = 工作区根；worktree = 该会话的 worktree）。 */
  cwd: string;
  isolation: CodingIsolationMode | 'scratch';
  /** worktree 模式的分支名。 */
  branch?: string;
  /** 当前 agent 自己的会话号（ACP sessionId / claude session id），续接 / 终端接手用。 */
  providerSessionId?: string;
  title: string;
  status: CodingSessionStatus;
  /** 最近一轮的口播摘要（≤ 200 字）。 */
  lastSummary?: string;
  /** 最近一轮的错误（失败时）。 */
  lastError?: string;
  /** 发起它的语音会话。 */
  originVoiceSessionId?: string;
  /** 最近一次给它派活的语音会话（中间区回显「这个会话的上次通话」用）。 */
  lastVoiceSessionId?: string;
  /** 当前正在跑的后台任务。 */
  activeTaskId?: string;
  /** 当前正在跑的子智能体运行（agent-runner run id）。 */
  activeRunId?: string;
  /** 正在等你的事（needs_you 时）：一句话 + 卡片 id。 */
  waiting?: { kind: 'question' | 'approval'; text: string; promptId?: string };
  /** 正在做什么（最新一条进度，≤ 120 字）。 */
  progress?: string;
  turnCount: number;
  createdAt: number;
  updatedAt: number;
}

export const CODING_TURN_STATUSES = ['running', 'done', 'failed', 'cancelled'] as const;
export type CodingTurnStatus = (typeof CODING_TURN_STATUSES)[number];

export interface CodingTurn {
  id: string;
  sessionId: string;
  /** 对应的后台任务。 */
  taskId: string;
  /** agent-runner 运行 id（可能一轮多次：追加指令在本轮结束后补跑）。 */
  runIds: string[];
  /** 这轮交给 agent 的需求（用户原话 + 追加）。 */
  prompt: string;
  status: CodingTurnStatus;
  /** 口播摘要。 */
  summary?: string;
  /** agent 最终输出（≤ 16KB，头尾保留）。 */
  result?: string;
  error?: string;
  /** 来源：voice=语音委派；ui=界面里直接打字给 agent。 */
  source: 'voice' | 'ui';
  /** 这一轮由哪个 agent 做（老数据没有：按会话当前 agent 算）。 */
  profile?: string;
  /** 这一轮是哪个 Agent 会话跑的。 */
  agentSessionId?: string;
  /** 语音委派来自哪次通话（语音会话号）。 */
  voiceSessionId?: string;
  /**
   * 随这一轮交给 agent 的照片（O5 用 take_photo 拍的，照片库 id；图片走 GET /photos/:id/image）。
   * 同一通电话里拍好、还没交出去的照片，在下一次委派时附上。
   */
  photos?: CodingTurnPhoto[];
  startedAt: number;
  endedAt?: number;
}

export interface CodingTurnPhoto {
  id: string;
  width: number;
  height: number;
}

/** 过程时间线里工具的类别（ACP tool kind 归一；dsh 等报 other 的按工具名推断）。 */
export type CodingToolKind = 'execute' | 'edit' | 'read' | 'search' | 'fetch' | 'think' | 'ask' | 'other';
export type CodingToolStatus = 'pending' | 'running' | 'done' | 'failed';

/**
 * 一轮里 agent 的过程（GET /coding/sessions/:id/turns/:turnId/timeline）：从运行日志（ACP session/update）还原，
 * 跟 Orca 一样逐条列出 agent 说的话、思考、调用的工具（命令 / 文件 + 输出）、计划。追加补跑的多次运行之间插一条 round。
 */
export type CodingTimelineItem =
  | { kind: 'message'; id: string; text: string }
  | { kind: 'thought'; id: string; text: string }
  | {
      kind: 'tool';
      id: string;
      /** 工具原名（Bash / exec_command / Edit…）。 */
      tool: string;
      toolKind: CodingToolKind;
      /** agent 给的标题（多半就是命令或文件名）。 */
      title: string;
      /** 主要参数：命令 / 文件路径 / 网址 / 查询词。 */
      input?: string;
      status: CodingToolStatus;
      /** 输出（尾部保留，≤ 6000 字）。 */
      output?: string;
      exitCode?: number;
      /** 改文件时的增删行数。 */
      diff?: { path: string; added: number; removed: number };
    }
  | { kind: 'plan'; id: string; entries: Array<{ text: string; status: 'pending' | 'in_progress' | 'completed' }> }
  | { kind: 'round'; id: string; index: number };

export interface CodingTurnTimeline {
  turnId: string;
  items: CodingTimelineItem[];
  /** 条目太多只留了最近的。 */
  truncated?: boolean;
}

/**
 * 一通电话的接续链（GET /coding/calls/:voiceSessionId/chain）：从最早那通到这一通（含），每通是接着前一通开的
 * （session.start.continueCall）。界面把整条链的转写连起来显示，与服务端拼给 O5 的原文口径一致。
 */
export interface CodingCallChain {
  calls: string[];
}

export interface CodingSessionDetail {
  session: CodingSession;
  turns: CodingTurn[];
  /** 在终端里接手这个会话的命令（cwd + resume 命令；agent 不支持时为空）。当前 Agent 会话的。 */
  takeover?: { cwd: string; command: string };
  /** 各 Agent 会话的终端接手命令（Agent 会话 id → 命令；没有会话号 / 不支持的不列）。 */
  agentTakeovers?: Record<string, string>;
}

export interface CodingDiff {
  cwd: string;
  /** git 仓库才有；普通文件夹 available=false。 */
  available: boolean;
  stat: string;
  patch: string;
  truncated: boolean;
  /** 未跟踪的新文件。 */
  untracked: string[];
  reason?: string;
}

/** 「合回主目录」的结果：merged=false 表示分支上没有新提交，不用合。冲突时已撤销合并，conflicts 列出冲突文件。 */
export type CodingMergeResult =
  | { ok: true; merged: boolean; target: string; commits: number }
  | { ok: false; error: string; conflicts?: string[] };

export const codingSendSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
  /** 换个 agent 做这一轮（缺省 = 会话当前 agent）：这种 agent 在会话里最近的那个 Agent 会话，没有就新开。 */
  profile: z.string().min(1).max(40).optional(),
  /** 发给这个会话里指定的 Agent 会话（优先于 profile）。 */
  agentSessionId: z.string().min(1).max(64).optional(),
  /** 新开一个这种 agent 的 Agent 会话（不续之前的上下文，附交接说明）。 */
  newAgent: z.string().min(1).max(40).optional(),
  /** 界面语言：agent 的口播总结用这个语言写（缺省中文）。 */
  language: z.enum(['zh-CN', 'en']).optional(),
});

/** 界面新开会话：message 可空——空着就只开一个空会话（选好工作区 / agent），第一句话在会话里再发。 */
export const codingNewSessionSchema = z.object({
  message: z.string().trim().max(20_000).optional(),
  workspaceId: z.string().min(1).optional(),
  profile: z.string().min(1).max(40).optional(),
  /** 界面语言：agent 的口播总结用这个语言写（缺省中文）。 */
  language: z.enum(['zh-CN', 'en']).optional(),
});
export type CodingNewSession = z.infer<typeof codingNewSessionSchema>;

/** 前台状态：当前工作区（语音委派没点名时用）。 */
export interface CodingFrontState {
  currentWorkspaceId?: string;
  workspaces: CodingWorkspace[];
  /** 已启用的 agent 档位（选择器用）。 */
  profiles: Array<{ name: string; label: string; isDefault: boolean }>;
}

/** 选工作区用的目录浏览（只列子目录；GET /coding/browse?path=）。 */
export interface CodingDirEntry {
  name: string;
  /** 绝对路径（真实路径）。 */
  path: string;
  /** 目录里有 .git。 */
  git: boolean;
  /** 已登记成工作区。 */
  registered: boolean;
}

export interface CodingDirListing {
  /** 当前目录（真实路径）。 */
  path: string;
  /** 上一级（已在根时为空）。 */
  parent?: string;
  /** 当前目录本身是不是 git 仓库。 */
  git: boolean;
  /** 当前目录能不能登记（系统根 / 整个主目录不能）。 */
  selectable: boolean;
  /** 子目录（不含隐藏目录，按名字排序）。 */
  entries: CodingDirEntry[];
  /** 子目录太多只给了前一部分。 */
  truncated: boolean;
  /** 常用起点（只列存在的）：key = home / desktop / documents / downloads（界面翻译），其余是相对主目录的名字（code、projects…）。 */
  shortcuts: Array<{ key: string; path: string }>;
}

export const codingCloseSchema = z.object({
  /** worktree 会话：没有未提交改动时顺手删掉 worktree 目录（分支保留）。 */
  removeWorktree: z.boolean().optional(),
});

export const codingCurrentWorkspaceSchema = z.object({
  workspaceId: z.string().min(1).nullable(),
});

/** coding 前台右侧开着的会话（null = 没开 / 关了）：语音委派没点名工作区 / 别的 agent 时就交给它。 */
export const codingFocusSchema = z.object({
  sessionId: z.string().min(1).max(64).nullable(),
});

export type CodingEvent =
  | { type: 'session'; session: CodingSession; ts: number }
  | { type: 'session_removed'; sessionId: string; ts: number }
  | { type: 'turn'; turn: CodingTurn; ts: number }
  | { type: 'workspaces'; state: CodingFrontState; ts: number };

/** 管理 WS 帧名。 */
export const CODING_EVENT_FRAME = 'coding.event';

/** 口播摘要标记：agent 每轮结尾按此格式输出一行，回填 O5 的只有这一行。 */
export const SPOKEN_SUMMARY_MARKER = '【口播摘要】';
