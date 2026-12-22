/**
 * 后台任务停止与失败的「可口播」文案（打断中止线）。
 *
 * 两类文本严格分开：
 * - error 字段 / 日志：给人看的说明，可以带英文细节与设置路径（task.error、trace-log）；
 * - 回填前台的话：简短中文、可直接念给用户（经 interaction-bridge 回填 O5，红线 §14.4「结论要可直接口播」）。
 *   英文报错（如 `brain llm http 500`）、配置键名、设置路径一律不进回填。
 *
 * 停止原因（CancelReason）见 @cpmo/protocol CANCEL_REASONS；停止状态机在 brain/index.ts（running → cancelling →
 * cancelled，超时与重启收口为 failed 但同样带 cancelReason）。
 */
import { CANCEL_REASONS, type CancelReason } from '@cpmo/protocol';

export { CANCEL_REASONS, type CancelReason };

/** brain.cancel 的选项（向后兼容 `{ sessionClosed: true }` 旧调用形态：缺省 reason 由它推断）。 */
export interface CancelOptions {
  /** 会话已关闭（等价 reason='session_end'；没有活连接可回填）。 */
  sessionClosed?: boolean;
  /** 停止原因；缺省 sessionClosed ? 'session_end' : 'user_stop'。 */
  reason?: CancelReason;
}

/** 落库的 cancel_reason 是否为合法停止原因（脏值/旧行一律视为无）。重启回灌与库回落视图共用。 */
export function isCancelReason(value: unknown): value is CancelReason {
  return typeof value === 'string' && (CANCEL_REASONS as readonly string[]).includes(value);
}

/** 解析 cancel 选项里的最终停止原因。 */
export function resolveCancelReason(opts: CancelOptions): CancelReason {
  if (opts.reason !== undefined) return opts.reason;
  return opts.sessionClosed === true ? 'session_end' : 'user_stop';
}

/** 停止原因 → task.error 说明（界面/日志可读，不回填前台）。user_stop 保持既有文案「任务已被用户取消」。 */
export const CANCEL_ERROR_NOTICES: Record<CancelReason, string> = {
  user_stop: '任务已被用户取消',
  voice: '用户口头取消了任务',
  session_end: '会话结束，任务已停止',
  model_abort: '前台放弃了这次委派，任务已停止',
  timeout: '任务总超时，已停止',
  restart: '服务重启，任务中断',
};

/**
 * 用户点「停止」时回填给前台最新开放管道的契约字面量（前台委派契约第 6 条按原文识别：
 * 收到「后台任务已取消。」简短告知用户）。其余开放管道回【忽略】，避免前台连念两遍。
 */
export const TASK_CANCELLED_BACKFILL_NOTICE = '后台任务已取消。';

/** 委派原话 → 口播用的简短任务名（去掉开头的「帮我/请」等，截到首个标点，≤12 字）。 */
export function shortTaskName(request: string): string {
  const stripped = request
    .trim()
    .replace(/^(?:请你|请|麻烦你|麻烦|帮我|帮忙|给我|你帮我|能不能|可以帮我)+/u, '')
    .trim();
  const clause = stripped.split(/[，,。.！!？?；;\n]/u)[0]?.trim() ?? '';
  const characters = Array.from(clause);
  return characters.length <= 12 ? clause : characters.slice(0, 12).join('');
}

/**
 * 停止时回填前台「最新开放管道」的一句话（undefined = 不回填：会话已结束 / 重启无活连接）。
 * - voice：用户口头说了「算了」，确认一句（带任务简称）；
 * - user_stop / model_abort：契约字面量「后台任务已取消。」；
 * - timeout：说清楚是时间不够，不念英文细节。
 */
export function cancelSpokenNotice(reason: CancelReason, request?: string): string | undefined {
  switch (reason) {
    case 'voice': {
      const name = request !== undefined ? shortTaskName(request) : '';
      return name !== '' ? `好，「${name}」已经停了。` : '好，已经停了。';
    }
    case 'user_stop':
    case 'model_abort':
      return TASK_CANCELLED_BACKFILL_NOTICE;
    case 'timeout':
      return '这件事花的时间太长，我没能在限定时间内做完，先停下了。';
    case 'session_end':
    case 'restart':
      return undefined;
  }
}

/** 任务失败的分类（决定回填前台的可口播说法；英文细节只进 error 字段）。 */
export type TaskFailureKind =
  | 'max_rounds'
  | 'total_timeout'
  | 'llm_timeout'
  | 'unconfigured'
  | 'llm_error'
  /** 请求超出任务模型的上下文长度（工具 schema / 历史太长；端点 400 "longer than the model's context length"）。 */
  | 'context_overflow'
  | 'disabled'
  | 'empty_result'
  | 'internal';

/**
 * 端点报错是不是「超出上下文长度」（OpenAI 兼容网关 400 的几种常见措辞：
 * "longer than the model's context length" / "maximum context length" / "context_length_exceeded" / "input is too long"）。
 */
export function isContextOverflowError(message: string): boolean {
  return /context[_ ]length|maximum context|context window|input is too long|too many tokens|prompt is too long/i.test(message);
}

/** ReAct 内部抛出的带分类失败（message = 写进 task.error 的详细说明）。 */
export class TaskFailure extends Error {
  constructor(
    readonly kind: TaskFailureKind,
    message: string,
  ) {
    super(message);
    this.name = 'TaskFailure';
  }
}

/** 失败分类 → 回填前台的一句话（拼在「任务执行失败：」之后念，简短中文）。 */
export function failureSpokenNotice(kind: TaskFailureKind, detail: { maxRounds?: number } = {}): string {
  switch (kind) {
    case 'max_rounds':
      return detail.maxRounds !== undefined
        ? `这件事步骤太多，我没能在限定的 ${detail.maxRounds} 轮内做完`
        : '这件事步骤太多，我没能在限定轮数内做完';
    case 'total_timeout':
      return '这件事花的时间太长，我没能在限定时间内做完';
    case 'llm_timeout':
      return '后台模型响应超时了，这次没能做完';
    case 'unconfigured':
      return '任务模型未配置，后台暂时做不了这件事';
    case 'llm_error':
      return '后台模型服务出错了，这次没能做完';
    case 'context_overflow':
      return '这件事的材料太多，超出了后台模型一次能处理的长度，这次没能做完';
    case 'disabled':
      return '后台任务模型已停用，暂时做不了这件事';
    case 'empty_result':
      return '后台这次没能整理出结论';
    case 'internal':
      return '后台处理出了点问题，这次没能做完';
  }
}

/**
 * 「尽力交付部分结果」的口播开场白（拼在结论之前念给用户）。两类场景共用：
 * - 模型主动 finish 且 status='partial'（自认没做完、先交一版）；
 * - 撞到轮数 / 时间上限被强制收尾（从前判 max_rounds/total_timeout 失败、无结论可交，现改为把手头的结论交出去）。
 *
 * 与 failureSpokenNotice('max_rounds') 的分工：那是**没有**结论、按失败收口的说法；这里**有**一份尽力而为的结论，
 * 只是可能不完整——先把它给用户，并说明可能有遗漏。detail.unfinished 非空时点出还差什么（≤80 字，超长截断）。
 */
export function partialResultSpokenPreamble(detail: { unfinished?: string } = {}): string {
  const base = '这件事步骤较多，我先把目前的结论给你，可能还不完整';
  const gap = detail.unfinished?.trim() ?? '';
  if (gap === '') return base;
  const shortGap = Array.from(gap).slice(0, 80).join('');
  return `${base}（还差：${shortGap}）`;
}

/** 停止宽限默认值：等 ReAct 退出且执行器里无该任务运行的上限，到点仍落终态（记 lingering）。 */
export const BRAIN_CANCEL_GRACE_MS = 5_000;
/** 宽限期内轮询执行器是否还有该任务运行的间隔。 */
export const BRAIN_CANCEL_POLL_MS = 100;
