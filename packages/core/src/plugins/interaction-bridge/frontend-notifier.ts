/**
 * 前台通知器：后台「独立通知前台模型」的唯一出口（经 input.standalone，origin=notice）。
 *
 * 这些来源都走这里（见 docs/后台主动性设计说明.md §3「无管道通知」）：
 * - 后台任务无管道收尾（管道已 rotated / aborted，或任务根本没有前台管道：cron / 规则闸 / 上一会话遗留）；
 * - 规则闸 G3 speak 反射弧（总线 BUS_TOPIC_CEREBELLUM_STANDALONE 的 summary）；
 * - 新会话开场的「让后台做完」回顾；
 * - 用户语音问进度、前台模型没去查时的真实进度补报（progress-question.ts）；
 * - 用户语音问算式、前台模型没调 calculate 且没说出正确结果时的计算结果补报（calc-question.ts）；
 * - （后台提问 / 主动进度各有自己的发送点，不经本类，但同受总开关控制。）
 *
 * 纪律（红线 §14.8 / §14「后台消息要克制」）：
 * - 只在总开关 `o5-adapter.standaloneEnabled` 打开且方言支持（`textChannelSupported`）时发；不支持一律丢弃，**绝不**退化成
 *   tool_result 回填（无主回填会被 O5 掐会话）；
 * - 回路此刻不能说话（后端未就绪 / 停止中 / 模型在说 / 切换中 / 接力中）→ 排队，说完再发；队列上限 3，超出丢最旧并记台账；
 * - 同 dedupeKey 60 s 内只发一次；
 * - 文本 ≤60 字，超长截断加「…」；
 * - 每次真正发出记一行 wire 台账 + metrics `standalone_notice{origin}`（由 onSent 回调落账）。
 */
import type { StandaloneOrigin } from '@cpmo/protocol';

/** 通知正文上限（字）。 */
export const NOTICE_MAX_CHARS = 60;
/** 同一 dedupeKey 的去重窗口。 */
export const NOTICE_DEDUPE_WINDOW_MS = 60_000;
/** 待发队列上限（模型在说时排队，超出丢最旧）。 */
export const NOTICE_QUEUE_LIMIT = 3;
/** 用户最近一次出声后这么久内不插话（与主动进度同口径）。 */
export const NOTICE_QUIET_AFTER_USER_MS = 1_500;
/** 暂时不能发时的重试间隔。 */
const RETRY_MS = 1_000;

/** 截到 ≤NOTICE_MAX_CHARS 字（按码点数），超出加「…」。 */
export function fitNotice(text: string, maxChars: number = NOTICE_MAX_CHARS): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length <= maxChars ? chars.join('') : `${chars.slice(0, maxChars - 1).join('')}…`;
}

export interface FrontendNotifierOptions {
  /** 真正发出一句（桥接到 adapter.sendStandalone(text, origin)）。 */
  send: (text: string, origin: StandaloneOrigin) => void;
  /** 通道是否可用：总开关打开且方言支持（adapter.textChannelSupported）。false 时通知直接丢弃。 */
  enabled: () => boolean;
  /** 此刻能不能说话：后端在线且模型就绪、没在停止 / 切换 / 接力、模型没在说。false 时排队。 */
  canSpeak: () => boolean;
  /** 用户最近一次出声的时刻（epoch ms；从没出声为 0）；缺省不看。 */
  lastUserVoiceAt?: () => number;
  quietAfterUserMs?: number;
  /** 发出后的落账（wire 台账 + metrics）；失败不反噬。 */
  onSent?: (text: string, origin: StandaloneOrigin, dedupeKey: string | undefined) => void;
  /** 被丢弃时的落账（reason: disabled | deduped | queue_full | cleared）。 */
  onDropped?: (text: string, origin: StandaloneOrigin, reason: NoticeDropReason) => void;
  dedupeWindowMs?: number;
  queueLimit?: number;
  maxChars?: number;
  now?: () => number;
}

export type NoticeDropReason = 'disabled' | 'deduped' | 'queue_full' | 'cleared';

export interface NotifyOptions {
  /** 同 key 在去重窗口内只发一次（规则 id / 任务 id 等）。 */
  dedupeKey?: string;
  /** 本条的字数上限（缺省用构造时的 maxChars）：英文句子按字母算长得多，调用方按语种放宽。 */
  maxChars?: number;
}

interface PendingNotice {
  text: string;
  origin: StandaloneOrigin;
  dedupeKey: string | undefined;
}

export class FrontendNotifier {
  private readonly queue: PendingNotice[] = [];
  private readonly lastByKey = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;
  private readonly dedupeWindowMs: number;
  private readonly queueLimit: number;
  private readonly maxChars: number;
  private readonly quietAfterUserMs: number;

  constructor(private readonly options: FrontendNotifierOptions) {
    this.now = options.now ?? Date.now;
    this.dedupeWindowMs = options.dedupeWindowMs ?? NOTICE_DEDUPE_WINDOW_MS;
    this.queueLimit = options.queueLimit ?? NOTICE_QUEUE_LIMIT;
    this.maxChars = options.maxChars ?? NOTICE_MAX_CHARS;
    this.quietAfterUserMs = options.quietAfterUserMs ?? NOTICE_QUIET_AFTER_USER_MS;
  }

  /** 待发条数（测试 / 诊断用）。 */
  get pending(): number {
    return this.queue.length;
  }

  /**
   * 请求通知前台模型一句。返回 true = 已发或已排队；false = 被丢弃（通道不可用 / 去重 / 空文本）。
   * 通道不可用时**不**排队——等它可用往往是下一个会话的事，陈旧通知不该跨会话冒出来。
   */
  notify(text: string, origin: StandaloneOrigin = 'notice', options: NotifyOptions = {}): boolean {
    const fitted = fitNotice(text, options.maxChars ?? this.maxChars);
    if (fitted === '') return false;
    if (!this.options.enabled()) {
      this.drop(fitted, origin, 'disabled');
      return false;
    }
    const key = options.dedupeKey;
    if (key !== undefined) {
      const last = this.lastByKey.get(key);
      if (last !== undefined && this.now() - last < this.dedupeWindowMs) {
        this.drop(fitted, origin, 'deduped');
        return false;
      }
      if (this.queue.some((item) => item.dedupeKey === key)) {
        this.drop(fitted, origin, 'deduped');
        return false;
      }
      this.lastByKey.set(key, this.now());
      this.pruneKeys();
    }
    this.queue.push({ text: fitted, origin, dedupeKey: key });
    while (this.queue.length > this.queueLimit) {
      const oldest = this.queue.shift()!;
      this.drop(oldest.text, oldest.origin, 'queue_full');
    }
    this.flush();
    return true;
  }

  /** 回路状态变了（模型就绪 / 说完了）：有待发的立刻再试一次，不等重试定时器。 */
  kick(): void {
    if (this.queue.length > 0) this.flush();
  }

  /** 会话结束 / 用户打断：待发全部作废（陈旧通知不该在下个回合冒出来）。 */
  clearAll(): void {
    for (const item of this.queue.splice(0)) this.drop(item.text, item.origin, 'cleared');
    this.cancelTimer();
  }

  /** 释放定时器（插件卸载）。 */
  dispose(): void {
    this.clearAll();
    this.lastByKey.clear();
  }

  private flush(): void {
    this.cancelTimer();
    while (this.queue.length > 0) {
      if (!this.options.enabled()) {
        // 发着发着通道没了（会话切到不支持的方言 / 开关被关）：清空，不等
        this.clearAll();
        return;
      }
      const waitQuiet = (this.options.lastUserVoiceAt?.() ?? 0) + this.quietAfterUserMs - this.now();
      if (waitQuiet > 0 || !this.options.canSpeak()) {
        this.schedule(Math.max(waitQuiet, RETRY_MS));
        return;
      }
      const item = this.queue.shift()!;
      try {
        this.options.send(item.text, item.origin);
      } catch {
        // 旁路纪律：通知失败不反噬会话
        continue;
      }
      try {
        this.options.onSent?.(item.text, item.origin, item.dedupeKey);
      } catch {
        // 落账失败同样不反噬
      }
    }
  }

  private drop(text: string, origin: StandaloneOrigin, reason: NoticeDropReason): void {
    try {
      this.options.onDropped?.(text, origin, reason);
    } catch {
      // 落账失败不反噬
    }
  }

  private pruneKeys(): void {
    if (this.lastByKey.size < 256) return;
    const cutoff = this.now() - this.dedupeWindowMs;
    for (const [key, at] of this.lastByKey) if (at < cutoff) this.lastByKey.delete(key);
  }

  private schedule(ms: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, ms);
    this.timer.unref?.();
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
