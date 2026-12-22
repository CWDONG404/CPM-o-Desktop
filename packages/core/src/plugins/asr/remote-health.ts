/**
 * 外部转写（asr.provider=remote）的运行状况：每段的成败记一笔，供就绪清单 / 设置页卡片如实显示，不再只是静默写 text_source=none。
 *
 * - 最近一次失败：时间 + 大类（classifyRemoteFailure：config 未配端点 / Key、auth 鉴权失败、timeout 超时、
 *   unreachable 连不上、protocol 服务端报错 / 协议不对、other）+ 原始报错（含 fetch 的底层原因码）；
 * - 熔断（只在能回退本机时由调用方使用）：连续失败 ≥ breakerFailures 段后的 breakerSkipMs 内直接走本机，
 *   过了窗口放一段去试外部服务（成功即恢复，失败再开一个窗口）——外部服务超时（30s）时不让每段都白等；
 * - 流水账不刷屏：只在「从成功转为失败」或「失败原因变了」时记一条 asr.remote.failed，每段失败连续期只记一次 asr.remote.fallback。
 * 进程内统计，重启清零。
 */
import type { AsrRemoteFailureKind, AsrRemoteHealth } from '@cpmo/protocol';

/** 连续失败多少段后熔断。 */
export const REMOTE_BREAKER_FAILURES = 3;
/** 熔断窗口（ms）：窗口内直接走本机，之后再试外部服务。 */
export const REMOTE_BREAKER_SKIP_MS = 60_000;
const MAX_ERROR_CHARS = 400;

const KIND_LABEL: Record<AsrRemoteFailureKind, string> = {
  config: '未配置',
  auth: '鉴权失败',
  timeout: '超时',
  unreachable: '连不上',
  protocol: '服务端报错',
  other: '其它错误',
};

/** 报错 → 大类（按报错文本判；鉴权优先于「连接失败」——WS 握手被 401 拒绝时报的是连接失败 + 401）。 */
export function classifyRemoteFailure(message: string): AsrRemoteFailureKind {
  if (/未配置/.test(message)) return 'config';
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|invalid[\s_-]?api[\s_-]?key|access[\s_-]?denied|鉴权|认证失败/i.test(message)) return 'auth';
  if (/超时|timed?[\s_-]?out|TimeoutError|ETIMEDOUT|aborted due to timeout/i.test(message)) return 'timeout';
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|getaddrinfo|fetch failed|socket hang up|连接失败|连接在任务完成前关闭/i.test(message)) {
    return 'unreachable';
  }
  if (/HTTP \d{3}|非 JSON|task failed|响应/i.test(message)) return 'protocol';
  return 'other';
}

/** 异常 → 一行可展示的报错（带 fetch 的底层原因：undici 只说 fetch failed，原因码在 cause 里）。 */
export function remoteErrorMessage(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  const detail = typeof cause?.code === 'string' ? cause.code : typeof cause?.message === 'string' ? cause.message : undefined;
  const message = detail !== undefined && !base.includes(detail) ? `${base}（${detail}）` : base;
  return message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message;
}

export interface RemoteAsrHealthOptions {
  breakerFailures?: number;
  breakerSkipMs?: number;
  log?: (kind: string, message: string, data?: unknown) => void;
  now?: () => number;
}

export class RemoteAsrHealth {
  private lastFailure: AsrRemoteHealth['lastFailure'];
  private lastSuccessAt: number | undefined;
  private consecutiveFailures = 0;
  private failures = 0;
  private successes = 0;
  private fallbacks = 0;
  private lastFallbackAt: number | undefined;
  private skipUntil = 0;
  private fallbackLogged = false;
  private readonly breakerFailures: number;
  private readonly breakerSkipMs: number;
  private readonly now: () => number;

  constructor(private readonly options: RemoteAsrHealthOptions = {}) {
    this.breakerFailures = Math.max(1, options.breakerFailures ?? REMOTE_BREAKER_FAILURES);
    this.breakerSkipMs = Math.max(0, options.breakerSkipMs ?? REMOTE_BREAKER_SKIP_MS);
    this.now = options.now ?? Date.now;
  }

  /** 熔断中：这一段别再等外部服务（调用方只在能回退本机时才据此跳过）。 */
  breakerOpen(): boolean {
    return this.consecutiveFailures >= this.breakerFailures && this.now() < this.skipUntil;
  }

  noteSuccess(): void {
    this.lastSuccessAt = this.now();
    this.successes += 1;
    this.consecutiveFailures = 0;
    this.skipUntil = 0;
    this.fallbackLogged = false;
  }

  /** 记一次失败，返回归一后的失败记录（调用方拼进回退失败的报错里）。 */
  noteFailure(error: unknown): NonNullable<AsrRemoteHealth['lastFailure']> {
    const message = remoteErrorMessage(error);
    const kind = classifyRemoteFailure(message);
    const changed = this.consecutiveFailures === 0 || this.lastFailure?.error !== message;
    const now = this.now();
    this.consecutiveFailures += 1;
    this.failures += 1;
    this.lastFailure = { at: now, kind, error: message };
    if (this.consecutiveFailures >= this.breakerFailures) this.skipUntil = now + this.breakerSkipMs;
    if (changed) {
      this.options.log?.('asr.remote.failed', `外部转写失败（${KIND_LABEL[kind]}）：${message}`, { kind, consecutiveFailures: this.consecutiveFailures });
    }
    return this.lastFailure;
  }

  /** 这一段改用了本机转写。 */
  noteFallback(): void {
    this.fallbacks += 1;
    this.lastFallbackAt = this.now();
    if (this.fallbackLogged) return;
    this.fallbackLogged = true;
    this.options.log?.('asr.remote.fallback', '外部转写不可用，这一段起改用本机模型转写（外部服务恢复后自动换回）', { consecutiveFailures: this.consecutiveFailures });
  }

  snapshot(fallback: { enabled: boolean; ready: boolean }): AsrRemoteHealth {
    return {
      ...(this.lastFailure !== undefined ? { lastFailure: { ...this.lastFailure } } : {}),
      ...(this.lastSuccessAt !== undefined ? { lastSuccessAt: this.lastSuccessAt } : {}),
      consecutiveFailures: this.consecutiveFailures,
      failures: this.failures,
      successes: this.successes,
      fallbackEnabled: fallback.enabled,
      fallbackReady: fallback.ready,
      fallbacks: this.fallbacks,
      ...(this.lastFallbackAt !== undefined ? { lastFallbackAt: this.lastFallbackAt } : {}),
    };
  }
}
