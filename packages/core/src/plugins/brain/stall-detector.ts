/**
 * 后台大脑 ReAct 循环的「停滞检测」纯函数模块（OpenHands StuckDetector 的简化版；接入在 index.ts 的
 * runToolCall / commitToolResult 之后由主线程做，本模块只负责判定、不碰执行与副作用）。
 *
 * - 动作指纹 actionFingerprint：工具名 + 参数对象 → 稳定字符串（递归按键排序的规范 JSON，忽略时间戳等易变键）。
 * - 结果指纹 resultFingerprint：结果文本规范化（去空白）+ 是否 error → 稳定字符串。
 * - 检测器维护最近 N 步滑动窗口（StallDetector 类，内部委托纯函数 evaluateWindow），识别两种停滞：
 *   ① repeat：相同动作指纹 + 相同结果指纹连续重复 ≥ 阈值（空转在同一步）；
 *   ② error-loop：相同动作指纹连续报错 ≥ 阈值（结果文本可不同，反复撞同一个错）。
 * - 判定三态 StallVerdict：`none` | `warn`（首次越过 warn 阈值，建议注入提醒让模型自救）|
 *   `stall`（继续越过 stall 阈值，建议中止 / 强制收尾）。判定只产出机器可读的结构字段
 *   （pattern / repeats / fingerprint / 阈值），面向模型/用户的提醒文案由 index.ts 这层边界组织。
 */

/** warn 阈值缺省：连续重复达到该次数首次告警（可传参）。 */
export const DEFAULT_STALL_THRESHOLD = 3;
/** 滑动窗口缺省步数（会被抬到 ≥ stallThreshold 以保证能数到 stall）。 */
export const DEFAULT_STALL_WINDOW = 8;
/**
 * 做指纹时默认忽略的易变参数键（任意层级）：时间戳 / trace / nonce 之类每次都变、
 * 不代表「换了做法」的字段。索引工具若有自己的易变键，经 volatileArgKeys 扩展，不改这里。
 */
export const DEFAULT_VOLATILE_ARG_KEYS: readonly string[] = [
  'timestamp',
  'ts',
  '_ts',
  'time',
  'now',
  'nonce',
  'requestId',
  'request_id',
  'traceId',
  'trace_id',
  'spanId',
  'span_id',
];
/** 结果指纹的规范化文本上限（结果本就 ≤2048B 回填，这里留足余量再截）。 */
export const RESULT_FINGERPRINT_MAX_CHARS = 4096;
/** 指纹内部分隔符（NUL，正常工具名 / JSON 里不会出现，杜绝拼接碰撞）。 */
const SEP = '\u0000';

/** 一次工具执行的输入（index.ts 每轮工具跑完后喂入）。args 建议传已 JSON.parse 的参数对象。 */
export interface ToolStep {
  /** 工具名（LlmToolCall.name）。 */
  toolName: string;
  /** 参数对象（建议传 JSON.parse 后的对象；传原始 JSON 字符串也可，只是不做键序归一）。 */
  args: unknown;
  /** 回填给模型的结果文本（tool 消息的 content）。 */
  resultText: string;
  /** 这次调用是否失败 / 被拒 / 超时（index.ts 可复用自身的失败前缀判定）。 */
  isError: boolean;
}

/** 检测器可调项（都可传参；未传走缺省）。 */
export interface StallDetectorOptions {
  /** warn 阈值：连续重复达到该次数首次告警。缺省 DEFAULT_STALL_THRESHOLD（3），内部最低钳到 2。 */
  threshold?: number;
  /** stall 阈值：连续重复达到该次数升级为停滞。缺省 threshold + 1，内部钳到 ≥ threshold + 1。 */
  stallThreshold?: number;
  /** 滑动窗口保留的最近步数。缺省 max(stallThreshold, DEFAULT_STALL_WINDOW)，内部抬到 ≥ stallThreshold。 */
  windowSize?: number;
  /** 做动作指纹时忽略的易变参数键。缺省 DEFAULT_VOLATILE_ARG_KEYS。 */
  volatileArgKeys?: readonly string[];
}

/** 归一后的生效配置（evaluateWindow 的入参之一）。 */
export interface ResolvedStallOptions {
  warnThreshold: number;
  stallThreshold: number;
  windowSize: number;
  volatileArgKeys: readonly string[];
}

/** 停滞种类：repeat = 同动作同结果空转；error-loop = 同动作反复报错。 */
export type StallPattern = 'repeat' | 'error-loop';

/** warn / stall 命中时随判定一起返回的结构字段（无散文，供 index.ts 组织提醒文案）。 */
export interface StallSignal {
  /** 命中的停滞种类。 */
  pattern: StallPattern;
  /** 触发命中的动作指纹（最近一步）。 */
  actionFingerprint: string;
  /** 最近一步的结果指纹（error-loop 时各步结果可不同，这里是最近一步的）。 */
  resultFingerprint: string;
  /** 当前连续重复 / 连续报错的次数。 */
  repeats: number;
  /** 当时生效的 warn 阈值。 */
  warnThreshold: number;
  /** 当时生效的 stall 阈值。 */
  stallThreshold: number;
}

/** 检测器三态判定。index.ts 按 kind 分支：warn → 注入提醒；stall → 中止 / 强制收尾。 */
export type StallVerdict =
  | { kind: 'none' }
  | ({ kind: 'warn' } & StallSignal)
  | ({ kind: 'stall' } & StallSignal);

/** 窗口里保存的单步指纹（比保留原始 step 更轻）。 */
export interface StepFingerprint {
  action: string;
  result: string;
  isError: boolean;
}

/** 把可调项归一成生效配置：warn ≥ 2，stall ≥ warn + 1，window ≥ stall。 */
export function resolveStallOptions(options: StallDetectorOptions = {}): ResolvedStallOptions {
  const warnThreshold = Math.max(2, Math.floor(options.threshold ?? DEFAULT_STALL_THRESHOLD));
  const stallThreshold = Math.max(warnThreshold + 1, Math.floor(options.stallThreshold ?? warnThreshold + 1));
  const requestedWindow = options.windowSize ?? Math.max(stallThreshold, DEFAULT_STALL_WINDOW);
  const windowSize = Math.max(Math.floor(requestedWindow), stallThreshold);
  const volatileArgKeys = options.volatileArgKeys ?? DEFAULT_VOLATILE_ARG_KEYS;
  return { warnThreshold, stallThreshold, windowSize, volatileArgKeys };
}

/**
 * 递归产出「键按字典序排序、去掉易变键与 undefined 值」的规范结构，再交给 JSON.stringify 得到稳定串。
 * 数组保序（顺序是语义）；环引用折成 '[cycle]'；非 JSON 值（函数 / symbol）由 JSON.stringify 自然丢弃。
 */
function canonicalValue(value: unknown, volatileKeys: ReadonlySet<string>, path: Set<unknown>): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (path.has(value)) return '[cycle]';
  path.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => canonicalValue(item, volatileKeys, path));
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) {
      if (volatileKeys.has(key)) continue;
      const child = source[key];
      if (child === undefined) continue;
      out[key] = canonicalValue(child, volatileKeys, path);
    }
    return out;
  } finally {
    path.delete(value);
  }
}

/**
 * 动作指纹：工具名 + 规范化参数。对象键序无关、易变键被剔除，所以「同一动作」稳定得到同一串。
 * 返回稳定字符串（可直接当 Map 键）；需要更紧凑可在调用侧再哈希。
 */
export function actionFingerprint(toolName: string, args: unknown, volatileArgKeys: readonly string[] = DEFAULT_VOLATILE_ARG_KEYS): string {
  const canonical = canonicalValue(args, new Set(volatileArgKeys), new Set());
  const body = JSON.stringify(canonical) ?? 'null';
  return `${toolName}${SEP}${body}`;
}

/** 结果文本规范化：去首尾空白、把连续空白压成单空格、截到上限（避免超长结果喂进指纹）。 */
export function normalizeResultText(resultText: string, maxChars: number = RESULT_FINGERPRINT_MAX_CHARS): string {
  const collapsed = resultText.replace(/\s+/gu, ' ').trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

/** 结果指纹：是否 error + 规范化结果文本。error 前缀让「成功」与「失败」即使正文相同也分得开。 */
export function resultFingerprint(resultText: string, isError: boolean, maxChars: number = RESULT_FINGERPRINT_MAX_CHARS): string {
  return `${isError ? 'err' : 'ok'}${SEP}${normalizeResultText(resultText, maxChars)}`;
}

/** 把一步 ToolStep 折成窗口里的指纹记录。 */
export function fingerprintStep(step: ToolStep, volatileArgKeys: readonly string[] = DEFAULT_VOLATILE_ARG_KEYS): StepFingerprint {
  return {
    action: actionFingerprint(step.toolName, step.args, volatileArgKeys),
    result: resultFingerprint(step.resultText, step.isError),
    isError: step.isError,
  };
}

/** 把连续次数映射到三态等级。 */
function classify(run: number, options: ResolvedStallOptions): StallVerdict['kind'] {
  if (run >= options.stallThreshold) return 'stall';
  if (run >= options.warnThreshold) return 'warn';
  return 'none';
}

const SEVERITY: Record<StallVerdict['kind'], number> = { none: 0, warn: 1, stall: 2 };

/**
 * 纯函数判定：只看窗口「尾部连续段」。
 * - repeat：从尾部往前数「动作指纹 + 结果指纹」都与最后一步相同的连续步数。
 * - error-loop：仅当最后一步报错时，从尾部往前数「动作指纹相同且都是 error」的连续步数（结果文本可不同）。
 * 两者各自定级，取更重的那个；同级取 repeats 更大的，再同取 repeat（交替动作因连续段被打断自然判 none）。
 */
export function evaluateWindow(window: readonly StepFingerprint[], options: ResolvedStallOptions): StallVerdict {
  const n = window.length;
  if (n === 0) return { kind: 'none' };
  const latest = window[n - 1]!;

  let repeatRun = 1;
  for (let i = n - 2; i >= 0; i--) {
    const step = window[i]!;
    if (step.action === latest.action && step.result === latest.result) repeatRun++;
    else break;
  }

  let errorRun = 0;
  if (latest.isError) {
    errorRun = 1;
    for (let i = n - 2; i >= 0; i--) {
      const step = window[i]!;
      if (step.action === latest.action && step.isError) errorRun++;
      else break;
    }
  }

  const candidates: Array<{ pattern: StallPattern; kind: StallVerdict['kind']; repeats: number }> = [
    { pattern: 'repeat', kind: classify(repeatRun, options), repeats: repeatRun },
    { pattern: 'error-loop', kind: classify(errorRun, options), repeats: errorRun },
  ];
  candidates.sort((a, b) => SEVERITY[b.kind] - SEVERITY[a.kind] || b.repeats - a.repeats);
  const best = candidates[0]!;
  if (best.kind === 'none') return { kind: 'none' };
  return {
    kind: best.kind,
    pattern: best.pattern,
    actionFingerprint: latest.action,
    resultFingerprint: latest.result,
    repeats: best.repeats,
    warnThreshold: options.warnThreshold,
    stallThreshold: options.stallThreshold,
  };
}

/**
 * 停滞检测器：每任务一个实例，维护最近 windowSize 步的滑动窗口。
 * 用法：index.ts 每轮工具执行后 `detector.record({ toolName, args, resultText, isError })`，拿回三态判定。
 * 判定逻辑全在纯函数 evaluateWindow 里，类只负责攒窗口。
 */
export class StallDetector {
  private readonly options: ResolvedStallOptions;
  private readonly window: StepFingerprint[] = [];

  constructor(options: StallDetectorOptions = {}) {
    this.options = resolveStallOptions(options);
  }

  /** 喂入一步并返回判定。会把窗口裁到 windowSize。 */
  record(step: ToolStep): StallVerdict {
    this.window.push(fingerprintStep(step, this.options.volatileArgKeys));
    if (this.window.length > this.options.windowSize) {
      this.window.splice(0, this.window.length - this.options.windowSize);
    }
    return evaluateWindow(this.window, this.options);
  }

  /** 不喂入、只按当前窗口重算判定。 */
  peek(): StallVerdict {
    return evaluateWindow(this.window, this.options);
  }

  /** 清空窗口（例如模型已按提醒换了做法、想重新计数时）。 */
  reset(): void {
    this.window.length = 0;
  }

  /** 当前窗口（只读，便于观测 / 落日志）。 */
  get steps(): readonly StepFingerprint[] {
    return this.window;
  }

  /** 生效配置（只读）。 */
  get config(): ResolvedStallOptions {
    return this.options;
  }
}
