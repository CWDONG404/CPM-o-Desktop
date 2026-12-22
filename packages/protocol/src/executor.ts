/**
 * Executor 执行器子系统共享类型（architecture.md §9.5）。
 *
 * 三件套的协议面：
 * - ExecutorDriverKind：沙盒分级档位（local 已实现；sandbox/e2b 预留；computer-use 未来）；
 * - ExecRequest：执行请求（cmd/args 直接命令 或 agentTask 交给 agent-runner 展开）；
 * - ExecEvent：流式执行事件（started/stdout/stderr/exit/killed，走 AgentBus topic 'executor'）；
 * - ExecRunRecord：审计模型（对应 SQLite executor_runs 表）；
 * - ExecResult：一次执行的聚合结果（给调用方，如 brain 的 shell 工具）。
 */
import { z } from 'zod';

// ─────────────────────────────────────────────────────────────
// 驱动档位
// ─────────────────────────────────────────────────────────────

/** 沙盒分级驱动档位（档位进配置中心，同一 ExecutorDriver 接口多实现）。 */
export const EXECUTOR_DRIVER_KINDS = ['local', 'sandbox', 'e2b', 'computer-use'] as const;
export const executorDriverKindSchema = z.enum(EXECUTOR_DRIVER_KINDS);
export type ExecutorDriverKind = z.infer<typeof executorDriverKindSchema>;

// ─────────────────────────────────────────────────────────────
// 执行请求
// ─────────────────────────────────────────────────────────────

/**
 * 执行请求：cmd/args（直接命令，不走 shell 解释器）或 agentTask（CLI agent
 * 任务描述，由 agent-runner 展开为具体命令）二者至少提供其一。
 *
 * env 语义（环境变量白名单制，不整体继承宿主环境）：
 * - envAllowlist：允许从宿主 process.env 透传的变量名清单；
 * - env：显式注入的键值（优先级高于透传）。
 */
export const execRequestSchema = z
  .object({
    /** 归属任务 ID（工作区目录 data/workspaces/<task_id>/ 与审计按此归档）。 */
    taskId: z.string().min(1),
    driver: executorDriverKindSchema.default('local'),
    /** 可执行文件（不经 shell，参数走 args）。 */
    cmd: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    /** CLI agent 任务描述（经 agent-runner 展开；local 驱动不直接接受）。 */
    agentTask: z.string().min(1).optional(),
    /** 工作目录；缺省用该任务的工作区目录。 */
    cwd: z.string().optional(),
    env: z.record(z.string()).default({}),
    envAllowlist: z.array(z.string()).default([]),
    /** 整体超时；缺省用配置中心 executor.defaultTimeoutMs。 */
    timeoutMs: z.number().int().positive().optional(),
    /**
     * 不透明载荷参数的下标（如交给 CLI agent 的任务正文，作为单个 argv 元素原样传入、不经 shell）：
     * 允许清单 / 阻断模式只匹配可执行文件与其余参数，不匹配这些载荷；审计命令行里只留摘要。
     */
    payloadArgs: z.array(z.number().int().nonnegative()).default([]),
  })
  .refine((value) => value.cmd !== undefined || value.agentTask !== undefined, {
    message: 'cmd 或 agentTask 必须至少提供一个',
  });
export type ExecRequest = z.infer<typeof execRequestSchema>;
export type ExecRequestInput = z.input<typeof execRequestSchema>;

// ─────────────────────────────────────────────────────────────
// 流式执行事件
// ─────────────────────────────────────────────────────────────

/** kill 原因：超时 / 主动取消。 */
export const execKillReasonSchema = z.enum(['timeout', 'cancelled']);
export type ExecKillReason = z.infer<typeof execKillReasonSchema>;

const execEventBase = {
  runId: z.string().min(1),
  taskId: z.string().min(1),
  /** 事件时间戳（ms）。 */
  at: z.number().int().nonnegative(),
};

/** 执行事件（流式上 AgentBus topic 'executor'；stdout/stderr 分片有界）。 */
export const execEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('started'),
    ...execEventBase,
    driver: executorDriverKindSchema,
    /** 展示用命令行（cmd + args 拼接，或 agent:<task> 摘要）。 */
    cmd: z.string(),
    cwd: z.string(),
  }),
  z.object({
    type: z.literal('stdout'),
    ...execEventBase,
    /** 同流内分片序号（从 0 递增）。 */
    seq: z.number().int().nonnegative(),
    /** 有界分片（≤ EXEC_EVENT_CHUNK_BYTES）。 */
    chunk: z.string(),
  }),
  z.object({
    type: z.literal('stderr'),
    ...execEventBase,
    seq: z.number().int().nonnegative(),
    chunk: z.string(),
  }),
  z.object({
    type: z.literal('exit'),
    ...execEventBase,
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    durationMs: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('killed'),
    ...execEventBase,
    reason: execKillReasonSchema,
  }),
]);
export type ExecEvent = z.infer<typeof execEventSchema>;
export type ExecEventType = ExecEvent['type'];

// ─────────────────────────────────────────────────────────────
// 审计模型（executor_runs 表）
// ─────────────────────────────────────────────────────────────

/** 一次执行的审计记录（cmd、driver、workspace、exit code、耗时、截断输出）。 */
export const execRunRecordSchema = z.object({
  /** 运行 ID（run_xxxxxxxx）。 */
  id: z.string().min(1),
  taskId: z.string().min(1),
  driver: executorDriverKindSchema,
  cmd: z.string(),
  cwd: z.string(),
  /** null = 未正常退出（spawn 失败 / 被 kill / 策略拦截）。 */
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  /** 输出头部截断（stdout+stderr 合并，≤ EXEC_OUTPUT_HEAD_BYTES）。 */
  outputHead: z.string(),
  createdAt: z.number().int().nonnegative(),
});
export type ExecRunRecord = z.infer<typeof execRunRecordSchema>;

// ─────────────────────────────────────────────────────────────
// 聚合结果
// ─────────────────────────────────────────────────────────────

/**
 * admin-server 面向执行器的网关接口（与 ConfigGateway/MetricsGateway 同一模式：
 * 由 @cpmo/core 实现并注入，admin-server 只依赖本接口）。
 */
export interface ExecutorGateway {
  /** 审计记录查询（新→旧；可按 taskId 过滤）。 */
  listRuns(taskId?: string, limit?: number): ExecRunRecord[];
  /** 终止一次进行中的运行；false = runId 不在运行中（已结束/不存在）。 */
  kill(runId: string): boolean;
}

/** 一次执行的聚合结果（给调用方；stdout/stderr 为有界捕获，完整流看事件/审计）。 */
export const execResultSchema = z.object({
  runId: z.string().min(1),
  taskId: z.string().min(1),
  driver: executorDriverKindSchema,
  /** exitCode === 0 且未被 kill 且无 spawn/策略错误。 */
  ok: z.boolean(),
  exitCode: z.number().int().nullable(),
  killed: execKillReasonSchema.optional(),
  durationMs: z.number().int().nonnegative(),
  stdout: z.string(),
  stderr: z.string(),
  /** 策略拦截 / spawn 失败 / 驱动未实现等的说明。 */
  error: z.string().optional(),
});
export type ExecResult = z.infer<typeof execResultSchema>;
