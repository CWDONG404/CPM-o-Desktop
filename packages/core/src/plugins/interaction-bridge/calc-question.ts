/**
 * 算式提问兜底（纯逻辑：判定 + 窗口状态机；interaction-bridge 只做接线）。
 *
 * 背景（2026-10-15 同事反馈「计算器调用」）：用户问「3125 乘以 2512 是多少」，前台 O5 没调 calculate，自己说「算出来了，
 * 三千一百二十五乘五百一十二等于一百六十万」——把 2512 听成 512、还说算过了；问「距离春节还有多少天」说「刚才计算出了点问题，
 * 我换个方式再算一次」，追问「办好了吗」答「还在算」，其实什么都没在算。calculate 本身在工具面里（session.init 有它），
 * 是模型没用；训练分布决定的事提示词压不住，所以和「问进度没查」同样在 CPM-o Desktop 侧兜底，默认提示词不动：
 *
 * - 算式提问：用户语音定稿**整句**就是一道「数字 运算 数字」的题（保守：只认加减乘除两个操作数，中文数字 / 阿拉伯数字都认，
 *   要有「算」类动词或「是多少 / 等于几」类问法），且 calculate 在本会话前台工具面里 → 开窗 CALC_QUESTION_WINDOW_MS；
 *   窗口内（或定稿前 CALC_QUESTION_LOOKBACK_MS 内）前台调了 calculate / delegate_task = 前台自己处理了，撤窗——
 *   除非它 calculate 算的不是用户问的那两个数（听错了，如 2512 → 512）：那就照旧盯着，最后看它说出口的结果对不对。
 *   到期没调：用真计算器（同一个 calculate worker）算一遍，等前台把话说完（安静 CALC_QUESTION_QUIET_MS 或封顶
 *   CALC_QUESTION_SETTLE_CAP_MS），看它说出口的数里有没有正确结果：有 → 只留痕（口算对了）；没有（说错了 / 没给结果）→
 *   开关开着且通道支持独立通知时经通知器递「【计算结果】…」（origin=notice）让前台更正 / 补上；v3 等不支持的只留痕。
 *   又来一句用户定稿 → 旧题作废（只留痕），按新句重判。
 * - 说做了没做：前台一轮话里说「算出来了 / 计算出了点问题」之类，本轮（自上一句用户定稿起，含定稿前 3 秒）却没调过
 *   calculate / delegate_task；或说「还在算」时本会话根本没有在办的事 → 留痕。说出口的话撤不回来，只记下来方便复盘。
 * 留痕一律走 wire 备注（bridge.calc_question / bridge.calc_claim_unbacked）+ trace；calculate 不是后台任务，没有任务过程行可挂。
 */

// ─────────────────────────────────────────────────────────────
// 数：中文数字 / 阿拉伯数字 → 规范十进制串（「3125」「0.185」「-2」），精确比较不过浮点
// ─────────────────────────────────────────────────────────────

const CN_DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 壹: 1, 二: 2, 贰: 2, 两: 2, 三: 3, 叁: 3, 四: 4, 肆: 4,
  五: 5, 伍: 5, 六: 6, 陆: 6, 七: 7, 柒: 7, 八: 8, 捌: 8, 九: 9, 玖: 9,
};
const CN_SMALL_UNITS: Record<string, bigint> = { 十: 10n, 拾: 10n, 百: 100n, 佰: 100n, 千: 1000n, 仟: 1000n };
const CN_BIG_UNITS: Array<[string, bigint]> = [
  ['亿', 100_000_000n],
  ['億', 100_000_000n],
  ['万', 10_000n],
  ['萬', 10_000n],
];
/** 中文数字字符（含单位、点、负号）。 */
export const CN_NUMBER_CHARS = '零〇一壹二贰两三叁四肆五伍六陆七柒八捌九玖十拾百佰千仟万萬亿億点負负';
const AR_UNIT: Record<string, bigint> = { 百: 100n, 千: 1000n, 万: 10_000n, 亿: 100_000_000n };

/** 万 / 亿 以下的一节（「三千一百二十五」「两千五」「一百二」「零五」）；不合法 → undefined。 */
function cnSection(text: string): bigint | undefined {
  if (text === '') return 0n;
  // 没有单位、两位以上：逐位读（「二零二六」= 2026）
  if (![...text].some((char) => char in CN_SMALL_UNITS)) {
    let value = 0n;
    for (const char of text) {
      const digit = CN_DIGITS[char];
      if (digit === undefined) return undefined;
      value = value * 10n + BigInt(digit);
    }
    return value;
  }
  let total = 0n;
  let pending: bigint | undefined;
  let lastUnit: bigint | undefined;
  let zeroSinceUnit = false;
  for (const char of text) {
    const digit = CN_DIGITS[char];
    if (digit !== undefined) {
      if (pending !== undefined && digit !== 0) return undefined; // 「三五百」这类不合法
      if (digit === 0) zeroSinceUnit = true;
      else pending = BigInt(digit);
      continue;
    }
    const unit = CN_SMALL_UNITS[char];
    if (unit === undefined) return undefined;
    if (lastUnit !== undefined && unit >= lastUnit) return undefined; // 单位要递降
    let multiplier: bigint;
    if (pending !== undefined) multiplier = pending;
    // 「十二」「一千零十」：十前面不带数 = 一十；其余单位前面必须有数
    else if (unit === 10n && (total === 0n || zeroSinceUnit)) multiplier = 1n;
    else return undefined;
    total += multiplier * unit;
    pending = undefined;
    lastUnit = unit;
    zeroSinceUnit = false;
  }
  if (pending !== undefined) {
    // 口语省略末位单位：「两千五」= 2500、「一百二」= 120；中间有「零」就是个位（「三千零五」= 3005）
    total += !zeroSinceUnit && lastUnit !== undefined && lastUnit > 10n ? pending * (lastUnit / 10n) : pending;
  }
  return total;
}

/** 中文整数（含万 / 亿两级）。 */
function cnInteger(text: string): bigint | undefined {
  for (const [unit, value] of CN_BIG_UNITS) {
    const at = text.indexOf(unit);
    if (at < 0) continue;
    const left = text.slice(0, at);
    const right = text.slice(at + unit.length);
    if (left === '') return undefined;
    const high = cnInteger(left);
    if (high === undefined) return undefined;
    // 「三万二」= 32000：大单位后只跟一个非零数字、中间没零，按省略了下一级单位读
    const lone = [...right].length === 1 ? CN_DIGITS[right] : undefined;
    const low = lone !== undefined && lone !== 0 ? BigInt(lone) * (value / 10n) : cnInteger(right);
    if (low === undefined || low >= value) return undefined;
    return high * value + low;
  }
  return cnSection(text);
}

/** 中文数字 → 规范十进制串；不是数 → undefined。 */
export function parseChineseNumber(raw: string): string | undefined {
  let text = raw;
  let negative = false;
  if (text.startsWith('负') || text.startsWith('負')) {
    negative = true;
    text = text.slice(1);
  }
  if (text === '') return undefined;
  const dot = text.indexOf('点');
  const integerText = dot < 0 ? text : text.slice(0, dot);
  const fractionText = dot < 0 ? '' : text.slice(dot + 1);
  if (dot >= 0 && fractionText === '') return undefined;
  const integer = integerText === '' ? undefined : cnInteger(integerText);
  if (integer === undefined) return undefined;
  let fraction = '';
  for (const char of fractionText) {
    const digit = CN_DIGITS[char];
    if (digit === undefined) return undefined;
    fraction += String(digit);
  }
  return normalizeDecimal(`${negative ? '-' : ''}${integer.toString()}${fraction !== '' ? `.${fraction}` : ''}`);
}

/** 阿拉伯数字（可带千分位、可带「万 / 亿 / 千 / 百」后缀）→ 规范十进制串。 */
export function parseArabicNumber(raw: string): string | undefined {
  const match = /^(-?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([百千万亿]?)$/.exec(raw);
  if (match === null) return undefined;
  const [, sign, integerPart, fractionPart = '', unitChar] = match;
  const unit = unitChar !== undefined && unitChar !== '' ? AR_UNIT[unitChar]! : 1n;
  const scale = BigInt(fractionPart.length);
  const mantissa = BigInt(`${integerPart!.replace(/,/g, '')}${fractionPart}`) * unit;
  return normalizeDecimal(`${sign}${shiftDecimal(mantissa, scale)}`);
}

/** 一个数字串（中文或阿拉伯）→ 规范十进制串。 */
export function parseNumberToken(token: string): string | undefined {
  return /\d/.test(token) ? parseArabicNumber(token) : parseChineseNumber(token);
}

/** mantissa / 10^scale 写成十进制串。 */
function shiftDecimal(mantissa: bigint, scale: bigint): string {
  if (scale === 0n) return mantissa.toString();
  const negative = mantissa < 0n;
  const digits = (negative ? -mantissa : mantissa).toString().padStart(Number(scale) + 1, '0');
  const cut = digits.length - Number(scale);
  return `${negative ? '-' : ''}${digits.slice(0, cut)}.${digits.slice(cut)}`;
}

/** 规范化：去掉多余的前导零 / 小数末尾零，「-0」记成「0」。 */
export function normalizeDecimal(text: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (match === null) return text;
  const [, sign, integerPart, fractionPart = ''] = match;
  const integer = integerPart!.replace(/^0+(?=\d)/, '');
  const fraction = fractionPart.replace(/0+$/, '');
  const body = fraction !== '' ? `${integer}.${fraction}` : integer;
  return body === '0' ? '0' : `${sign}${body}`;
}

/** 十进制串 → (mantissa, scale)。 */
function decimalParts(text: string): { mantissa: bigint; scale: number } {
  const [integerPart, fractionPart = ''] = text.replace(/^-/, '').split('.');
  const mantissa = BigInt(`${integerPart}${fractionPart}`);
  return { mantissa: text.startsWith('-') ? -mantissa : mantissa, scale: fractionPart.length };
}

/** 四舍五入到 places 位小数（远离零进位）。 */
function roundDecimal(text: string, places: number): string {
  const { mantissa, scale } = decimalParts(text);
  if (scale <= places) return normalizeDecimal(text);
  const divisor = 10n ** BigInt(scale - places);
  const negative = mantissa < 0n;
  const magnitude = negative ? -mantissa : mantissa;
  let rounded = magnitude / divisor;
  if ((magnitude % divisor) * 2n >= divisor) rounded += 1n;
  return normalizeDecimal(shiftDecimal(negative ? -rounded : rounded, BigInt(places)));
}

/**
 * 说出口的数算不算「答对了」：数值相等；或说的数带小数、位数比结果少，结果四舍五入到同样位数后相等（「三点三三」≈ 10/3）。
 * 整数不容差（「大约九十五」不算答对 94.72——用户要的是精确值）。
 */
export function numberMatchesResult(spoken: string, result: string): boolean {
  const a = normalizeDecimal(spoken);
  const b = normalizeDecimal(result);
  if (a === b) return true;
  const places = decimalParts(a).scale;
  return places > 0 && places < decimalParts(b).scale && roundDecimal(b, places) === a;
}

const NUMBER_TOKEN = new RegExp(`-?\\d+(?:,\\d{3})*(?:\\.\\d+)?[百千万亿]?|[${CN_NUMBER_CHARS}]+`, 'gu');

/**
 * 一段口播里说到的数（规范十进制串，按出现顺序）。单个汉字的「一 / 两 / 十」多半是「一下」「两个」「十分」，不算；
 * 解析不了的串（「万一」「一点」）跳过。
 */
export function extractSpokenNumbers(text: string): string[] {
  return spokenNumberTokens(text).numbers;
}

/**
 * 口播里的数，分两份：numbers = 多字中文数 / 阿拉伯数（可信）；singles = 单个汉字数字（「三加五等于八」的「八」，
 * 但也可能是「一下」的「一」）。singles 只拿来认「答对了」（误认只是少补报一次），不拿来判「答错了」。
 */
export function spokenNumberTokens(text: string): { numbers: string[]; singles: string[] } {
  const numbers: string[] = [];
  const singles: string[] = [];
  for (const match of text.matchAll(NUMBER_TOKEN)) {
    const token = match[0];
    const value = parseNumberToken(token);
    if (value === undefined) continue;
    if (!/\d/.test(token) && [...token].length < 2) singles.push(value);
    else numbers.push(value);
  }
  return { numbers, singles };
}

// ─────────────────────────────────────────────────────────────
// 算式提问判定（保守：整句就是一道两个操作数的加减乘除题）
// ─────────────────────────────────────────────────────────────

export type CalcOperator = '+' | '-' | '*' | '/';

/** 一道算式提问。 */
export interface ArithmeticQuestion {
  /** 用户原话（定稿转写）。 */
  text: string;
  /** 两个操作数（规范十进制串）。 */
  left: string;
  right: string;
  operator: CalcOperator;
  /** 交给 calculate 的表达式（「3125 * 2512」）。 */
  expression: string;
  /** 通知 / 留痕里的写法（「3125×2512」）。 */
  display: string;
}

/** 运算词 → 运算符。「除」单说有歧义（书面「A 除 B」是 B÷A），只认「除以」。 */
const OPERATOR_WORDS: Array<[string, CalcOperator]> = [
  ['乘以', '*'], ['乘上', '*'], ['乘', '*'], ['×', '*'], ['*', '*'], ['x', '*'], ['X', '*'], ['·', '*'],
  ['除以', '/'], ['÷', '/'], ['/', '/'],
  ['加上', '+'], ['加', '+'], ['+', '+'],
  ['减去', '-'], ['减', '-'], ['-', '-'],
];
const DISPLAY_OPERATOR: Record<CalcOperator, string> = { '+': '+', '-': '-', '*': '×', '/': '÷' };

/** 只转义正则语法字符（u 模式下多余的转义如 \/、\- 会报错）。 */
const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NUMBER_SOURCE = `(-?\\d+(?:,\\d{3})*(?:\\.\\d+)?[百千万亿]?|[${CN_NUMBER_CHARS}]+)`;
const OPERATOR_SOURCE = `(${OPERATOR_WORDS.map(([word]) => escapeRegExp(word)).join('|')})`;
/** 句首：语气词 + 请求 / 「算」类动词（都可省）。 */
const PREFIX_SOURCE =
  '((?:(?:那么|那|好的|好|来|喂|哎|诶|啊)[,，、]?)*)' +
  '(?:请问|请你|请|麻烦你|麻烦|你)?(?:再|也|就)?(?:帮我|给我|帮忙|替我|帮)?(?:再)?' +
  '(计算一下|计算|算一下|算一算|算算|算下|口算一下|心算一下|算)?(?:一下)?[,，、:：]?';
/** 句尾问法（可省）：「是多少」「等于几」「等于」「=」。 */
const SUFFIX_SOURCE = '((?:的结果)?(?:是|等于|得|会是|为)?(?:多少|几|啥|什么)(?:呢|啊|呀|嘛|吧)?|等于|=)?';
const QUESTION_PATTERN = new RegExp(`^${PREFIX_SOURCE}${NUMBER_SOURCE}${OPERATOR_SOURCE}${NUMBER_SOURCE}${SUFFIX_SOURCE}$`, 'u');

const FULL_WIDTH: Record<string, string> = { '．': '.', '＋': '+', '－': '-', '＊': '*', '／': '/', '＝': '=', '，': '，', '　': '' };

/** 全角转半角、去空白与犹豫词（「呃」「嗯」「额」）。 */
function normalizeUtterance(text: string): string {
  return text
    .replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[．＋－＊／＝　]/g, (char) => FULL_WIDTH[char] ?? char)
    .replace(/\s+/g, '')
    .replace(/[呃嗯额]/g, '');
}

/**
 * 判一句定稿是不是算式提问；不是 → undefined。整句必须能完整拆成「[请求 / 算] 数 运算 数 [是多少]」，
 * 并且至少有「算」类动词、句尾问法或问号之一（光说「3125 乘 2512」可能只是在陈述）。百分比、乘方、三个以上的数都不认。
 */
export function parseArithmeticQuestion(raw: string): ArithmeticQuestion | undefined {
  let text = normalizeUtterance(raw).replace(/^[,，、。.!！]+/, '');
  const tail = /[?？。.!！~～…]+$/.exec(text);
  const asked = tail !== null && /[?？]/.test(tail[0]);
  if (tail !== null) text = text.slice(0, tail.index);
  const match = QUESTION_PATTERN.exec(text);
  if (match === null) return undefined;
  const [, , verb = '', leftToken = '', operatorWord = '', rightToken = '', suffix = ''] = match;
  if (verb === '' && suffix === '' && !asked) return undefined;
  const operator = OPERATOR_WORDS.find(([word]) => word === operatorWord)?.[1];
  const left = parseNumberToken(leftToken);
  const right = parseNumberToken(rightToken);
  if (operator === undefined || left === undefined || right === undefined) return undefined;
  const rightShown = right.startsWith('-') ? `(${right})` : right;
  return {
    text: raw,
    left,
    right,
    operator,
    expression: `${left} ${operator} ${right}`,
    display: `${left}${DISPLAY_OPERATOR[operator]}${rightShown}`,
  };
}

/** 计算器回填里的数值结果（ok 且 type=number）；别的形态 → undefined。 */
export function calculatorNumber(raw: string): { value: string; display: string } | undefined {
  try {
    const parsed = JSON.parse(raw) as { ok?: unknown; result?: { type?: unknown; value?: unknown; display?: unknown } };
    if (parsed.ok !== true || parsed.result?.type !== 'number') return undefined;
    const { value, display } = parsed.result;
    return typeof value === 'string' && typeof display === 'string' ? { value, display } : undefined;
  } catch {
    return undefined;
  }
}

/** 计算器没算出来时的错误码（留痕用）。 */
function calculatorErrorCode(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { code?: unknown } };
    return typeof parsed.error?.code === 'string' ? parsed.error.code : 'unexpected_result';
  } catch {
    return 'unparsable_result';
  }
}

/** 前台说出口的话对这道题算不算答了：correct=说到了正确结果；wrong=说了别的数（操作数以外）；unanswered=没给结果。 */
export type CalcAnswer = 'correct' | 'wrong' | 'unanswered';

export function classifyAnswer(
  spokenNumbers: readonly string[],
  question: ArithmeticQuestion,
  result: string,
  singles: readonly string[] = [],
): CalcAnswer {
  if ([...spokenNumbers, ...singles].some((number) => numberMatchesResult(number, result))) return 'correct';
  const operands = new Set([normalizeDecimal(question.left), normalizeDecimal(question.right)]);
  return spokenNumbers.some((number) => !operands.has(normalizeDecimal(number))) ? 'wrong' : 'unanswered';
}

/**
 * 前台说出口的数里有没有用户问的两个操作数（按转写）：没有 = 它多半听成了别的数（2512 → 512）——这时到底是前台听错还是本机 ASR
 * 转错说不准，补报改成请前台向用户核对，而不是直接「按这个结果告诉用户」。
 */
export function spokeQuestionOperands(spokenNumbers: readonly string[], question: ArithmeticQuestion): boolean {
  const spoken = new Set(spokenNumbers.map((number) => normalizeDecimal(number).replace(/^-/, '')));
  return [question.left, question.right].every((operand) => spoken.has(normalizeDecimal(operand).replace(/^-/, '')));
}

// ─────────────────────────────────────────────────────────────
// 「说做了没做」：口播里声称算过 / 正在算
// ─────────────────────────────────────────────────────────────

/** 声称已经算过（含「算出了问题」）。「我算一下」是将要做，不算。 */
const CLAIM_DONE_PATTERN = /算出来了|算好了|算完了|我算了一下|帮你算了|计算结果(?:是|为)|计算出了点?问题|计算出错|计算失败/u;
/** 声称正在算。 */
const CLAIM_IN_PROGRESS_PATTERN = /还在算|正在算|在算了|计算中/u;

export type CalcClaimKind = 'done' | 'in_progress';

/** 一轮口播里的计算声称（第一处）；没有 → undefined。 */
export function findCalcClaim(text: string): { kind: CalcClaimKind; phrase: string } | undefined {
  const done = CLAIM_DONE_PATTERN.exec(text);
  if (done !== null) return { kind: 'done', phrase: done[0] };
  const progress = CLAIM_IN_PROGRESS_PATTERN.exec(text);
  return progress !== null ? { kind: 'in_progress', phrase: progress[0] } : undefined;
}

// ─────────────────────────────────────────────────────────────
// 窗口状态机（每会话一个）
// ─────────────────────────────────────────────────────────────

/** 用户问完算式后等前台自己去调 calculate / delegate_task 的窗口（与问进度兜底同口径）。 */
export const CALC_QUESTION_WINDOW_MS = 4_000;
/** 定稿到达前这么久内前台已调过 calculate / delegate_task 也算「前台处理了」（前台听音频，常比本机 ASR 定稿快）。 */
export const CALC_QUESTION_LOOKBACK_MS = 3_000;
/** 窗口到期后等前台把话说完：不在说、且这么久没出新字，才看它说了什么。 */
export const CALC_QUESTION_QUIET_MS = 1_500;
/** 从提问起最多等这么久（前台一直在说也到点判）。 */
export const CALC_QUESTION_SETTLE_CAP_MS = 15_000;
const SETTLE_POLL_MS = 500;
/**
 * 这么久内前台调过 calculate / delegate_task、或刚收到过回填 / 通知：口播里的「算出来了」多半是在转述结果
 * （后台委派的计算、迟到的回填），不算没着落。
 */
export const CALC_CLAIM_RECENT_MS = 20_000;
/** 记下的口播文字上限（只为找数字 / 留痕）。 */
const SPOKEN_MAX_CHARS = 400;
const NOTE_EXCERPT_CHARS = 120;

/** 补报的处置：spoken=已经由通知器递给前台；unsupported=语音通道不支持独立通知；disabled=开关关着；repeated=同一道题刚补报过；skipped=不需要（答对了 / 没算出来）。 */
export type CalcDelivery = 'spoken' | 'unsupported' | 'disabled' | 'repeated' | 'skipped';

/** 一次算式提问的结局：前台答的情况，或 failed（计算器也没算出来）/ superseded（用户已经说下一句了）。 */
export type CalcQuestionOutcome = CalcAnswer | 'failed' | 'superseded';

export interface CalcQuestionHost {
  /** calculate 在本会话前台工具面里吗（gpt-live / 开关关掉时不在：不管）。 */
  calculateOnSurface(): boolean;
  /** 用真计算器算（与前台调用同一个 calculate worker），返回原始回填 JSON。 */
  calculate(expression: string): Promise<string>;
  /** 前台此刻在说话吗。 */
  speaking(): boolean;
  /** 本会话有在办的事吗（未闭合的前台调用 / 在办的后台任务）：「还在算」有没有着落。 */
  hasActiveWork(): boolean;
  /** 前台最近一次收到回填 / 通知的时刻（epoch ms；从没有 = 0）。 */
  lastInformedAt(): number;
  /** 经通知器补报一句；返回处置（开关 / 通道 / 去重由宿主判）。 */
  deliver(text: string, dedupeKey: string): Exclude<CalcDelivery, 'skipped'>;
  /** 留痕：wire 备注 bridge.<type> + trace（summary 是给人看的一句）。失败不反噬。 */
  note(type: 'calc_question' | 'calc_claim_unbacked', payload: Record<string, unknown>, summary: string): void;
  now?(): number;
}

interface PendingCalc {
  question: ArithmeticQuestion;
  askedAt: number;
  phase: 'window' | 'computing' | 'settling';
  spoken: string;
  result?: { value: string; display: string };
  /** 前台调了 calculate，但算的不是用户问的那两个数（多半听错了，如 2512 → 512）：记下它算的表达式，这道题照旧盯着。 */
  mismatchedCall?: string;
  timer?: NodeJS.Timeout;
}

/** 前台 calculate 调用里的表达式；参数不是 {expression: string} → undefined。 */
export function calculationExpression(argsRaw: string): string | undefined {
  try {
    const parsed = JSON.parse(argsRaw) as { expression?: unknown };
    return typeof parsed.expression === 'string' ? parsed.expression : undefined;
  } catch {
    return undefined;
  }
}

/** 前台算的表达式里有没有用户问的两个数（按绝对值）和同一种运算：没有 = 算的不是这道题。 */
export function calculationCoversQuestion(expression: string, question: ArithmeticQuestion): boolean {
  const numbers = new Set([...expression.matchAll(/\d+(?:\.\d+)?/g)].map((match) => normalizeDecimal(match[0])));
  const magnitude = (value: string): string => value.replace(/^-/, '');
  return numbers.has(magnitude(question.left)) && numbers.has(magnitude(question.right)) && expression.includes(question.operator);
}

/** 补报正文（通知器再截到 ≤60 字）：result = 直接给结果；confirm = 前台像是听成了别的数，请它向用户核对。 */
export function calcNoticeText(question: ArithmeticQuestion, result: string, kind: CalcNoticeKind = 'result'): string {
  return kind === 'confirm'
    ? `【计算核对】转写是${question.display}=${result}，和你刚才算的不同，请向用户确认。`
    : `【计算结果】${question.display}=${result}，请按这个结果告诉用户。`;
}

export type CalcNoticeKind = 'result' | 'confirm';

/**
 * 计算器 display 只留 6 位小数：极小的结果（1÷3000000）会显示成 0。这种时候改用 value，截到 6 位有效数字。
 */
export function shownResult(result: { value: string; display: string }): string {
  if (normalizeDecimal(result.display) !== '0' || normalizeDecimal(result.value) === '0') return result.display;
  const match = /^(-?)0\.(0*)(\d+)$/.exec(normalizeDecimal(result.value));
  if (match === null) return result.value;
  const [, sign, zeros, digits] = match;
  return `${sign}0.${zeros}${digits!.slice(0, 6)}`;
}

/** 留痕的一句话。 */
export function calcQuestionSummary(
  question: ArithmeticQuestion,
  outcome: CalcQuestionOutcome,
  delivery: CalcDelivery,
  result?: string,
  errorCode?: string,
  mismatchedCall?: string,
): string {
  const equation = result !== undefined ? `${question.display}=${result}` : question.display;
  const lead = mismatchedCall !== undefined ? `用户问算式，前台调了 calculate 但算的是「${mismatchedCall}」` : '用户问算式，前台没调 calculate';
  if (outcome === 'failed') return `${lead}——计算器也没算出来（${errorCode ?? 'unknown'}）：${equation}`;
  if (outcome === 'superseded') return `${lead}——用户已接着说下一句，不再补报：${equation}`;
  if (outcome === 'correct') return `${lead}——${mismatchedCall !== undefined ? '说出口的结果' : '口算结果'}与计算器一致：${equation}`;
  const what = outcome === 'wrong' ? '说的数不对' : '也没给结果';
  switch (delivery) {
    case 'spoken':
      return `${lead}、${what}——系统补报：${equation}`;
    case 'unsupported':
      return `${lead}、${what}——当前语音通道不支持补报，仅记录：${equation}`;
    case 'disabled':
      return `${lead}、${what}——补报开关已关，仅记录：${equation}`;
    default:
      return `${lead}、${what}——同一道题刚补报过，不再重复：${equation}`;
  }
}

/** 「说做了没做」的一句话。 */
export function calcClaimSummary(kind: CalcClaimKind, phrase: string): string {
  return kind === 'done'
    ? `前台说「${phrase}」，但这一轮没调 calculate / delegate_task（说做了没做）`
    : `前台说「${phrase}」，但本会话没有在办的计算或后台任务（说做了没做）`;
}

const excerpt = (text: string): string => {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length <= NOTE_EXCERPT_CHARS ? chars.join('') : `…${chars.slice(-NOTE_EXCERPT_CHARS).join('')}`;
};

/**
 * 每会话一个：同一时刻最多一道待兜底的算式提问；另按「一来一回」（自上一句用户定稿起）检查计算声称有没有着落。
 * bridge 只需把五类事件喂进来：用户语音定稿 userFinal、前台工具调用 toolCalled、口播文字 assistantText、
 * 口播回合结束 assistantTurnEnded、会话停止 / 结束 clear。所有回调都吞异常（旁路纪律）。
 */
export class CalcQuestionWatch {
  private pending: PendingCalc | undefined;
  private lastCallAt = Number.NEGATIVE_INFINITY;
  /** 最近一次 calculate / delegate_task 调用（定稿前回看用：calculate 算的不是这道题时照样开窗）。 */
  private lastCall: { name: string; expression?: string } | undefined;
  private lastAssistantTextAt = Number.NEGATIVE_INFINITY;
  /** 最近几秒的口播文字（带时刻）：前台常在本机 ASR 定稿之前就开口作答，开窗时把这段一并算进「它说了什么」。 */
  private recentText: Array<{ at: number; text: string }> = [];
  /** 本来一回（自上一句用户定稿起）：前台调过 calculate / delegate_task 没有、记过声称没有（每来一回只记一次）。 */
  private exchange = { backed: false, flagged: false };
  private turnText = '';
  private readonly now: () => number;

  constructor(private readonly host: CalcQuestionHost) {
    this.now = host.now ?? (() => Date.now());
  }

  /** 正在等的算式提问（测试 / 诊断用）。 */
  get pendingQuestion(): ArithmeticQuestion | undefined {
    return this.pending?.question;
  }

  userFinal(text: string): void {
    try {
      const now = this.now();
      this.supersede();
      const calledJustBefore = now - this.lastCallAt <= CALC_QUESTION_LOOKBACK_MS;
      this.exchange = { backed: calledJustBefore, flagged: false };
      if (!this.host.calculateOnSurface()) return;
      const question = parseArithmeticQuestion(text);
      if (question === undefined) return;
      // 定稿前刚调过：委派了，或 calculate 算的就是这道题 → 交给前台；calculate 算的是别的数 → 照样盯着
      const earlier = calledJustBefore ? this.lastCall : undefined;
      const mismatchedCall =
        earlier?.name === 'calculate' && earlier.expression !== undefined && !calculationCoversQuestion(earlier.expression, question)
          ? earlier.expression
          : undefined;
      if (calledJustBefore && mismatchedCall === undefined) return;
      // 定稿前 LOOKBACK 内已经说出口的（前台听音频，常抢在定稿前作答「三乘四等于十二」）也算它的回答，免得把答对的题当成没答
      const spokenBefore = this.recentText
        .filter((item) => now - item.at <= CALC_QUESTION_LOOKBACK_MS)
        .map((item) => item.text)
        .join('');
      const pending: PendingCalc = {
        question,
        askedAt: now,
        phase: 'window',
        spoken: spokenBefore.slice(-SPOKEN_MAX_CHARS),
        ...(mismatchedCall !== undefined ? { mismatchedCall } : {}),
      };
      pending.timer = setTimeout(() => this.expireWindow(pending), CALC_QUESTION_WINDOW_MS);
      pending.timer.unref?.();
      this.pending = pending;
    } catch {
      this.drop();
    }
  }

  toolCalled(name: string, argsRaw = ''): void {
    if (name !== 'calculate' && name !== 'delegate_task') return;
    const expression = name === 'calculate' ? calculationExpression(argsRaw) : undefined;
    this.lastCallAt = this.now();
    this.lastCall = { name, ...(expression !== undefined ? { expression } : {}) };
    this.exchange.backed = true;
    // 前台调了 calculate，可算的不是用户问的两个数（截图里 2512 听成 512 的情形）：记下来，这道题照旧盯着、最后看它说出口的对不对
    const pending = this.pending;
    if (pending !== undefined && expression !== undefined && !calculationCoversQuestion(expression, pending.question)) {
      pending.mismatchedCall = expression;
      return;
    }
    // 前台自己去算 / 委派了（哪怕过了窗口）：这道题交给它
    this.drop();
  }

  assistantText(text: string): void {
    if (text === '') return;
    const now = this.now();
    this.lastAssistantTextAt = now;
    this.recentText.push({ at: now, text });
    while (this.recentText.length > 0 && (now - this.recentText[0]!.at > CALC_QUESTION_LOOKBACK_MS || this.recentText.length > 64)) {
      this.recentText.shift();
    }
    this.turnText = (this.turnText + text).slice(-SPOKEN_MAX_CHARS);
    if (this.pending !== undefined) this.pending.spoken = (this.pending.spoken + text).slice(-SPOKEN_MAX_CHARS);
  }

  assistantTurnEnded(): void {
    const text = this.turnText;
    this.turnText = '';
    try {
      this.checkClaim(text);
    } catch {
      // 旁路纪律
    }
    if (this.pending?.phase === 'settling') this.settle(this.pending);
  }

  clear(): void {
    this.drop();
    this.turnText = '';
    this.recentText = [];
  }

  private drop(): void {
    if (this.pending?.timer !== undefined) clearTimeout(this.pending.timer);
    this.pending = undefined;
  }

  /** 用户又说了一句：旧题作废。窗口已过（前台确实没调）的记一笔 superseded，窗口内的直接撤。 */
  private supersede(): void {
    const pending = this.pending;
    this.drop();
    if (pending === undefined || pending.phase === 'window') return;
    this.record(pending, 'superseded', 'skipped');
  }

  private expireWindow(pending: PendingCalc): void {
    if (this.pending !== pending) return;
    pending.phase = 'computing';
    pending.timer = undefined;
    this.host
      .calculate(pending.question.expression)
      .then((raw) => {
        if (this.pending !== pending) return;
        const result = calculatorNumber(raw);
        if (result === undefined) {
          this.pending = undefined;
          this.record(pending, 'failed', 'skipped', calculatorErrorCode(raw));
          return;
        }
        pending.result = result;
        pending.phase = 'settling';
        this.settle(pending);
      })
      .catch(() => {
        if (this.pending !== pending) return;
        this.pending = undefined;
        this.record(pending, 'failed', 'skipped', 'calculator_unavailable');
      });
  }

  /** 等前台说完（安静 QUIET_MS）或到封顶，再看它说出口的数。 */
  private settle(pending: PendingCalc): void {
    if (this.pending !== pending || pending.phase !== 'settling') return;
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.timer = undefined;
    const now = this.now();
    const quiet = !this.host.speaking() && now - this.lastAssistantTextAt >= CALC_QUESTION_QUIET_MS;
    if (!quiet && now - pending.askedAt < CALC_QUESTION_SETTLE_CAP_MS) {
      pending.timer = setTimeout(() => this.settle(pending), SETTLE_POLL_MS);
      pending.timer.unref?.();
      return;
    }
    this.pending = undefined;
    try {
      const result = pending.result!;
      const { numbers, singles } = spokenNumberTokens(pending.spoken);
      const answer = classifyAnswer(numbers, pending.question, result.value, singles);
      // 前台算的 / 说的不是转写里那两个数：说不准是谁听错了，补报改成请它向用户核对
      const notice: CalcNoticeKind =
        pending.mismatchedCall !== undefined || (answer === 'wrong' && !spokeQuestionOperands(numbers, pending.question)) ? 'confirm' : 'result';
      const delivery: CalcDelivery =
        answer === 'correct'
          ? 'skipped'
          : this.host.deliver(calcNoticeText(pending.question, shownResult(result), notice), `calc-question:${pending.question.expression}`);
      this.record(pending, answer, delivery, undefined, delivery === 'skipped' ? undefined : notice);
    } catch {
      // 旁路纪律：兜底失败不反噬会话
    }
  }

  private record(
    pending: PendingCalc,
    outcome: CalcQuestionOutcome,
    delivery: CalcDelivery,
    errorCode?: string,
    notice?: CalcNoticeKind,
  ): void {
    try {
      const result = pending.result !== undefined ? shownResult(pending.result) : undefined;
      this.host.note(
        'calc_question',
        {
          text: pending.question.text,
          expression: pending.question.expression,
          ...(result !== undefined ? { result } : {}),
          ...(errorCode !== undefined ? { errorCode } : {}),
          ...(pending.mismatchedCall !== undefined ? { mismatchedCall: pending.mismatchedCall } : {}),
          ...(notice !== undefined ? { notice } : {}),
          outcome,
          delivery,
          spoken: excerpt(pending.spoken),
          waitedMs: this.now() - pending.askedAt,
        },
        calcQuestionSummary(pending.question, outcome, delivery, result, errorCode, pending.mismatchedCall),
      );
    } catch {
      // 旁路纪律
    }
  }

  private checkClaim(text: string): void {
    if (this.exchange.flagged || this.exchange.backed || text === '' || !this.host.calculateOnSurface()) return;
    const now = this.now();
    if (now - this.lastCallAt <= CALC_CLAIM_RECENT_MS || now - this.host.lastInformedAt() <= CALC_CLAIM_RECENT_MS) return;
    const claim = findCalcClaim(text);
    if (claim === undefined) return;
    if (claim.kind === 'in_progress' && this.host.hasActiveWork()) return;
    this.exchange.flagged = true;
    this.host.note('calc_claim_unbacked', { kind: claim.kind, phrase: claim.phrase, spoken: excerpt(text) }, calcClaimSummary(claim.kind, claim.phrase));
  }
}
