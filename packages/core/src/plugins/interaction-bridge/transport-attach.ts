/**
 * 一代连接层的挂接辅助（会话切换：同一 core 会话串行承载多条 O5 连接，每条连接 = 一代）。
 *
 * - TransportAttachment：本代连接上注册的回调（ws.onLifecycle / ws.onClose）的退订函数，与会话级 cleanups 分开保存——
 *   切换时先退订上一代的回调再关它的 ws，旧连接的关闭 / closed 帧才不会被当成「语音模型断开」报错；
 * - BackendReadyGate：等「语音模型侧就绪」（session.created，或兜底的首个模型下行事件）的一次性闸门，
 *   带上限超时与中止信号；连接关闭 / 会话结束 / 服务端 closed 即失败。
 */

/** 切换时等新一代连接就绪（排队 + 冷启动）的上限：真机冷启动 17–28s，排队另算；超过视为切换失败。 */
export const ROTATION_READY_TIMEOUT_MS = 60_000;

export class TransportAttachment {
  private cleanups: Array<() => void> = [];

  /** 登记一个退订函数（本代连接上注册的回调）。 */
  hold(off: () => void): void {
    this.cleanups.push(off);
  }

  /** 退订本代连接上的全部回调（幂等；退订失败不影响其余）。 */
  detach(): void {
    for (const off of this.cleanups.splice(0)) {
      try {
        off();
      } catch {
        // 退订失败不影响其余清理
      }
    }
  }
}

export class BackendReadyGate {
  private settled = false;
  private resolveFn: (() => void) | undefined;
  private rejectFn: ((error: Error) => void) | undefined;
  private readonly promise: Promise<void>;

  constructor() {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveFn = resolve;
      this.rejectFn = reject;
    });
    // 没人等（首代 startSession 不等就绪）时不要留下未处理的 rejection
    this.promise.catch(() => undefined);
  }

  get isSettled(): boolean {
    return this.settled;
  }

  /** 语音模型侧就绪（session.created / 首个模型事件）。 */
  ready(): void {
    if (this.settled) return;
    this.settled = true;
    this.resolveFn?.();
  }

  /** 连接关闭 / 服务端 closed / 会话结束：就绪不会再来。 */
  fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.rejectFn?.(error);
  }

  /** 等就绪：超时或 signal 中止都以错误结束（闸门本身同时标记为已失败）。 */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.settled) return this.promise;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(new Error(`等待语音模型就绪超时（${timeoutMs}ms）：新一代连接未收到 session.created`));
      }, timeoutMs);
      timer.unref?.();
      const onAbort = (): void => this.fail(new Error('切换被中止'));
      if (signal !== undefined) {
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
      this.promise
        .then(resolve, reject)
        .finally(() => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        });
    });
  }
}
