/**
 * 「把一场会话推到外部对话库 / 语料库」的可插拔接缝（POST /api/v1/sessions/:id/push 数据面）。
 *
 * 本文件只定义**接缝**，不含任何具体目标的实现：
 * - 推送目标由某个 core 插件实现并经 `ctx.sessionPush` 提供（见 @cpmo/core services/session-push.ts）；
 * - 本发行没装任何推送目标时 `ctx.sessionPush` 缺席 → 管理面不挂该路由 / 返回「未接线」，
 *   界面据此隐藏入口（不要渲染一个点了必失败的按钮）。
 *
 * 典型目标是「上传一个会话导出包 → 拿到一个 import job → 轮询到 done/failed」这类异步导入，
 * 所以结果里同时有 `status`（我方视角：已完成 / 仍在排队）与 `jobStatus`（目标侧原话）。
 */

/**
 * 推送失败分类（各自对应指路文案；REST 层据此映射 HTTP 状态码）。
 *
 * **开放联合**：内置这七项覆盖了「停用 / 没配 / 本地没这会话 / 鉴权 / 连不上 / 格式 / 其它」
 * 这条通用链路；某个目标有自己的失败形态时可直接用自定义字符串，REST 层 default 分支按
 * 「上游侧失败」处理，不需要改公共代码。
 */
export type SessionPushErrorKind =
  /** 推送目标未启用。 */
  | 'disabled'
  /** 目标已启用但缺凭据 / 缺地址。 */
  | 'not_configured'
  /** 本地没有这场会话。 */
  | 'session_not_found'
  /** 目标拒绝凭据（无效 / 过期 / 被吊销）。 */
  | 'auth_failed'
  /** 端点不可达（网络错误 / 超时 / 5xx / 响应不是约定的信封）。 */
  | 'unreachable'
  /** 目标拒收导出格式。 */
  | 'format_rejected'
  /** 导入以其他原因失败。 */
  | 'import_failed'
  /** 目标自有的失败形态（REST 层按「上游侧失败」处理）。 */
  | (string & {});

/** 推送失败（message 即可直接展示的指路文案：说清哪一步、为什么、下一步做什么）。 */
export class SessionPushError extends Error {
  constructor(
    readonly kind: SessionPushErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'SessionPushError';
  }
}

/** 跨包 / 跨 realm 安全的判别（不止 instanceof：打包后可能有两份类对象）。 */
export function isSessionPushError(error: unknown): error is SessionPushError {
  return (
    error instanceof SessionPushError ||
    (typeof error === 'object' && error !== null && (error as Error).name === 'SessionPushError')
  );
}

/** 推送结果（done=目标侧已完成；pending=轮询窗口内仍在排队/处理，稍后到目标侧查看，**不算失败**）。 */
export interface SessionPushResult {
  sessionId: string;
  /** 目标侧的导入作业 id（没有作业概念的目标可填空串）。 */
  jobId: string;
  /** done=已导入；pending=仍在排队 / 处理中（轮询窗口用尽，不算失败）。 */
  status: 'done' | 'pending';
  /** 目标侧原始作业状态（queued / running / done …，原话透传）。 */
  jobStatus: string;
  /** done 时可直接打开的目标侧链接；没有则 null（界面据此决定要不要给跳转）。 */
  url: string | null;
  /** 可直接展示的一句话结果说明。 */
  detail: string;
  /** 目标侧导入告警（没有则空数组）。 */
  warnings: string[];
}

/** 管理面用的推送网关（由实现推送目标的 core 插件提供；缺席 = 本发行没有推送目标）。 */
export interface SessionPushGateway {
  /** 目标标识（由实现方自取，如 `'my-corpus'`）：只用于日志与界面措辞，公共代码不对取值做分支。 */
  readonly targetId: string;
  /** 组包并推送；失败抛 {@link SessionPushError}（kind 分类 + 指路文案）。 */
  pushSession(sessionId: string): Promise<SessionPushResult>;
}
