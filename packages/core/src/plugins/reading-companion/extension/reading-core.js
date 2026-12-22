// CPM-o 浏览器伴读：纯逻辑层（不碰 DOM、不碰 chrome.*）。
//
// - content script 里由 manifest 先于 content.js 注入（同一个 isolated world，挂到 globalThis.__cpmoReadingCore）；
// - background service worker 以副作用方式 `import './reading-core.js'` 后从 globalThis 取；
// - Node 单测直接 require（module.exports）。
//
// 契约（帧格式 / 机器码 / 命令名）以 @cpmo/protocol 的 reading-companion.ts 为准，这里的常量与之逐项一致（有单测守）。
// 错误只给机器码 + 机器可读的细节（`key=value`），给人看的话在 core / 界面渲染处拼。
(function (root) {
  'use strict';

  /** 帧格式版本（READING_COMPANION_PROTOCOL_VERSION）。 */
  const PROTOCOL_VERSION = 1;

  /** 扩展执行失败的机器码（READING_COMPANION_EXTENSION_ERROR_CODES）。 */
  const EXTENSION_ERROR_CODES = Object.freeze([
    'no_active_tab',
    'restricted_page',
    'block_not_found',
    'no_tour',
    'bad_args',
    'unknown_action',
    'script_error',
  ]);

  /** 交给活动标签页 content script 执行的命令。 */
  const CONTENT_ACTIONS = Object.freeze([
    'page_read',
    'section_read',
    'highlight',
    'highlight_clear',
    'tour',
    'tour_control',
    'tour_state',
    'translate_apply',
    'translate_clear',
    'act',
  ]);

  /** background 自己处理的命令（标签页级）。 */
  const BACKGROUND_ACTIONS = Object.freeze(['tabs_list', 'tab_activate', 'goto']);

  /** content script 只在用户点气泡按钮时发的事件（page_changed 由 background 发）。 */
  const USER_EVENT_NAMES = Object.freeze(['tour_step', 'tour_end', 'highlight_ack']);

  /** WS 关闭码（READING_COMPANION_CLOSE）。 */
  const CLOSE = Object.freeze({ badToken: 4001, replaced: 4002, forbiddenOrigin: 4003 });

  /** 各处长度 / 数量上限（字符数一律按 Unicode 码点算）。 */
  const LIMITS = Object.freeze({
    pageBlocks: 20,
    heading: 60,
    blockText: 80,
    interactive: 60,
    controlText: 60,
    sectionText: 90,
    sectionTextFull: 2000,
    sectionLimitDefault: 40,
    sectionLimitMax: 80,
    sectionScanMax: 5000,
    shortPage: 15,
    sectionCandidates: 10,
    autoSteps: 8,
    autoNote: 60,
    tourSteps: 12,
    blockList: 12,
    note: 500,
    textMatch: 400,
    translation: 6000,
    translateItems: 200,
    tabs: 30,
    tabTitle: 80,
    tabUrl: 200,
    errorMessage: 500,
  });

  /** 重连退避：3 s 起、失败翻倍封顶 30 s、连上重置；令牌错 / Origin 被拒固定 60 s；被顶掉固定 15 s（两边都翻倍会互踢）。 */
  const BACKOFF = Object.freeze({
    initialMs: 3000,
    capMs: 30000,
    rejectedMs: 60000,
    replacedMs: 15000,
    userActivityDebounceMs: 2000,
    pingMs: 20000,
    keepaliveMinutes: 0.5,
  });

  // ───────────────────────── 文本 ─────────────────────────

  /** 空白折叠成单个空格并去首尾。 */
  function normalizeSpace(s) {
    return String(s == null ? '' : s)
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** 按 Unicode 码点截断（不会切出半个代理对）。 */
  function truncate(s, max) {
    const str = String(s == null ? '' : s);
    const n = Math.max(0, Math.trunc(Number(max)) || 0);
    if (str.length <= n) return str;
    const cps = Array.from(str);
    return cps.length <= n ? str : cps.slice(0, n).join('');
  }

  /** 折叠空白后按码点截断。 */
  function clip(s, max) {
    return truncate(normalizeSpace(s), max);
  }

  // ───────────────────────── 参数 ─────────────────────────

  /** 整数（数字或纯数字串，允许小数截断）；其余返回 null。 */
  function toInt(v) {
    if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
    if (typeof v === 'string' && /^\s*[-+]?\d+(\.\d+)?\s*$/.test(v)) return Math.trunc(Number(v));
    return null;
  }

  /** 元素编号：正整数（数字或纯数字串）；负数、小数、NaN、其它类型一律 null。编号从 1 起。 */
  function parseBlockId(v) {
    let n = null;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
    if (n === null || !Number.isSafeInteger(n) || n < 1) return null;
    return n;
  }

  function isBlockId(v) {
    return parseBlockId(v) !== null;
  }

  /** 可选编号参数：缺省 → value undefined；给了但不合法 → ok:false（调用方回 bad_args）。 */
  function optionalBlock(v) {
    if (v === undefined || v === null || v === '') return { ok: true, value: undefined };
    const n = parseBlockId(v);
    return n === null ? { ok: false } : { ok: true, value: n };
  }

  /** 逗号分隔的编号串（如 "2,5, 7"）或数组 → 去重、丢非法、最多 12 个。 */
  function parseBlockList(input) {
    let parts;
    if (Array.isArray(input)) parts = input;
    else if (typeof input === 'string') parts = input.split(/[\s,，、;；]+/);
    else if (typeof input === 'number') parts = [input];
    else return [];
    const out = [];
    for (const p of parts) {
      const n = parseBlockId(p);
      if (n === null || out.includes(n)) continue;
      out.push(n);
      if (out.length >= LIMITS.blockList) break;
    }
    return out;
  }

  /** 布尔开关：true / 'true' / 1 / '1'。 */
  function flag(v) {
    return v === true || v === 1 || v === 'true' || v === '1';
  }

  /** section_read 分页：limit 缺省 40、范围 1..80；offset 缺省 0、夹到 [0, total]。 */
  function clampPage(offset, limit, total) {
    const n = Math.max(0, toInt(total) || 0);
    let lim = toInt(limit);
    if (lim === null) lim = LIMITS.sectionLimitDefault;
    lim = Math.min(Math.max(1, lim), LIMITS.sectionLimitMax);
    let start = toInt(offset);
    if (start === null || start < 0) start = 0;
    if (start > n) start = n;
    return { offset: start, limit: lim, start, end: Math.min(n, start + lim) };
  }

  // ───────────────────────── 错误 ─────────────────────────

  function isErrorCode(code) {
    return typeof code === 'string' && EXTENSION_ERROR_CODES.indexOf(code) >= 0;
  }

  /** 构造错误载荷 { code, message }；未知 code 一律落 script_error。message 是机器可读细节（如 `block=12`）。 */
  function makeError(code, message) {
    return {
      code: isErrorCode(code) ? code : 'script_error',
      message: truncate(message == null ? '' : String(message), LIMITS.errorMessage),
    };
  }

  /** 任意抛出物 → 错误载荷：带合法 code 的原样保留，其余（运行时异常）记 script_error。 */
  function toErrorPayload(err) {
    if (err && typeof err === 'object' && isErrorCode(err.code)) return makeError(err.code, err.message);
    const msg = err && typeof err === 'object' && 'message' in err ? err.message : err;
    return makeError('script_error', msg == null ? '' : String(msg));
  }

  // ───────────────────────── 导览 ─────────────────────────

  function clampIndex(i, n) {
    const total = Math.max(0, toInt(n) || 0);
    if (total === 0) return 0;
    const v = toInt(i);
    if (v === null) return 0;
    return Math.min(Math.max(0, v), total - 1);
  }

  /** 自动讲解词：标题优先，否则正文开头（≤60 字）。 */
  function defaultNote(heading, text) {
    return clip(heading, LIMITS.autoNote) || clip(text, LIMITS.autoNote);
  }

  /**
   * tour.steps 归一化：每步 {block?, text?, note?}，必须有 block 或 text；裸数字视作 {block}。最多 12 步。
   * 返回 { ok:true, steps } 或 { ok:false, error }。缺省 / null = 空数组（= 自动排步）。
   */
  function normalizeSteps(raw) {
    if (raw === undefined || raw === null) return { ok: true, steps: [] };
    if (!Array.isArray(raw)) return { ok: false, error: makeError('bad_args', 'arg=steps') };
    const steps = [];
    for (let i = 0; i < raw.length && steps.length < LIMITS.tourSteps; i++) {
      let s = raw[i];
      if (typeof s === 'number' || (typeof s === 'string' && isBlockId(s))) s = { block: s };
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        return { ok: false, error: makeError('bad_args', `arg=steps[${i}]`) };
      }
      const b = optionalBlock(s.block);
      if (!b.ok) return { ok: false, error: makeError('bad_args', `arg=steps[${i}].block`) };
      const text = typeof s.text === 'string' ? clip(s.text, LIMITS.textMatch) : '';
      if (b.value === undefined && !text) return { ok: false, error: makeError('bad_args', `arg=steps[${i}]`) };
      const note = typeof s.note === 'string' ? truncate(s.note.trim(), LIMITS.note) : '';
      const step = { note };
      if (b.value !== undefined) step.block = b.value;
      if (text) step.text = text;
      steps.push(step);
    }
    return { ok: true, steps };
  }

  /** 页面模块 → 自动导览步（≤8 步；讲解词 = 标题 || 正文开头 ≤60 字）。 */
  function buildAutoSteps(blocks) {
    const out = [];
    if (!Array.isArray(blocks)) return out;
    for (const b of blocks) {
      if (!b || typeof b !== 'object') continue;
      const id = parseBlockId(b.block);
      if (id === null) continue;
      const note = defaultNote(b.heading, b.text);
      if (!note) continue;
      out.push({ block: id, note });
      if (out.length >= LIMITS.autoSteps) break;
    }
    return out;
  }

  /** 新导览（steps 非空；start 夹到合法范围）；steps 为空返回 null。状态对象不可变，迁移函数都返回新对象。 */
  function createTour(steps, start) {
    if (!Array.isArray(steps) || steps.length === 0) return null;
    return { steps: steps.slice(), index: clampIndex(start, steps.length) };
  }

  function tourCurrent(tour) {
    return tour ? tour.steps[tour.index] || null : null;
  }

  function tourIsLast(tour) {
    return !!tour && tour.index >= tour.steps.length - 1;
  }

  function tourNext(tour) {
    return tour ? { steps: tour.steps, index: Math.min(tour.index + 1, tour.steps.length - 1) } : null;
  }

  function tourPrev(tour) {
    return tour ? { steps: tour.steps, index: Math.max(tour.index - 1, 0) } : null;
  }

  function tourGoto(tour, index) {
    return tour ? { steps: tour.steps, index: clampIndex(index, tour.steps.length) } : null;
  }

  function tourEnd() {
    return null;
  }

  /** tour / tour_control / tour_state 的结果形状。 */
  function tourSnapshot(tour) {
    const step = tourCurrent(tour);
    if (!step) return { active: false };
    const snap = { active: true, index: tour.index, total: tour.steps.length, note: step.note || '' };
    if (step.block !== undefined) snap.block = step.block;
    return snap;
  }

  /**
   * 模型驱动的翻页（tour_control）：next / prev 到头就停住；goto 夹到范围；end 结束。
   * 返回 { ok:true, tour, ended } 或 { ok:false, error }。
   */
  function tourControl(tour, action, index) {
    if (!tour) return { ok: false, error: makeError('no_tour', '') };
    switch (action) {
      case 'next':
        return { ok: true, tour: tourNext(tour), ended: false };
      case 'prev':
        return { ok: true, tour: tourPrev(tour), ended: false };
      case 'goto': {
        if (toInt(index) === null) return { ok: false, error: makeError('bad_args', 'arg=index') };
        return { ok: true, tour: tourGoto(tour, index), ended: false };
      }
      case 'end':
        return { ok: true, tour: tourEnd(), ended: true };
      default:
        return { ok: false, error: makeError('bad_args', 'arg=action') };
    }
  }

  /**
   * 用户点气泡按钮（唯一会回发事件的路径）：
   * next 在最后一步 = 结束（tour_end）；next / prev = tour_step；end = tour_end；prev 在第一步不动、不发事件。
   * 返回 { tour, event: 'tour_step' | 'tour_end' | null }。
   */
  function userTourAction(tour, act) {
    if (!tour) return { tour: null, event: null };
    if (act === 'end') return { tour: null, event: 'tour_end' };
    if (act === 'next') {
      if (tourIsLast(tour)) return { tour: null, event: 'tour_end' };
      return { tour: tourNext(tour), event: 'tour_step' };
    }
    if (act === 'prev') {
      if (tour.index <= 0) return { tour, event: null };
      return { tour: tourPrev(tour), event: 'tour_step' };
    }
    return { tour, event: null };
  }

  // ───────────────────────── 地址 ─────────────────────────

  /** 浏览器不允许扩展注入脚本的页面。 */
  const RESTRICTED_SCHEME_PREFIXES = Object.freeze([
    'chrome:',
    'chrome-untrusted:',
    'chrome-search:',
    'chrome-error:',
    'chrome-extension:',
    'edge:',
    'edge-extension:',
    'brave:',
    'opera:',
    'vivaldi:',
    'about:',
    'view-source:',
    'devtools:',
    'data:',
  ]);

  /** 扩展商店（Chrome 禁止任何扩展在这里注入）。 */
  function isStoreUrl(lower) {
    let u;
    try {
      u = new URL(lower);
    } catch (_e) {
      return false;
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.hostname === 'chromewebstore.google.com') return true;
    if (u.hostname === 'chrome.google.com' && /^\/webstore(\/|$)/.test(u.pathname)) return true;
    if (u.hostname === 'microsoftedge.microsoft.com' && /^\/addons(\/|$)/.test(u.pathname)) return true;
    return false;
  }

  function isRestrictedUrl(url) {
    if (typeof url !== 'string') return false;
    const lower = url.trim().toLowerCase();
    if (!lower) return false;
    for (const p of RESTRICTED_SCHEME_PREFIXES) if (lower.startsWith(p)) return true;
    return isStoreUrl(lower);
  }

  function isHttpUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return false;
    try {
      const u = new URL(url.trim());
      return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
    } catch (_e) {
      return false;
    }
  }

  // ───────────────────────── 重连退避 ─────────────────────────

  /**
   * 一次断线后的等待：返回 { waitMs, nextDelayMs }。delayMs 是当前退避基数（连上时重置为 BACKOFF.initialMs）。
   * 4001 / 4003（令牌错 / Origin 被拒）→ 60 s；4002（被顶掉）→ 固定 15 s；其余 → 等 delayMs，下次翻倍封顶 30 s。
   */
  function backoffAfterClose(delayMs, code) {
    if (code === CLOSE.badToken || code === CLOSE.forbiddenOrigin) {
      return { waitMs: BACKOFF.rejectedMs, nextDelayMs: BACKOFF.capMs };
    }
    if (code === CLOSE.replaced) return { waitMs: BACKOFF.replacedMs, nextDelayMs: BACKOFF.replacedMs };
    const cur = toInt(delayMs);
    const base = cur === null || cur < BACKOFF.initialMs ? BACKOFF.initialMs : Math.min(cur, BACKOFF.capMs);
    return { waitMs: base, nextDelayMs: Math.min(BACKOFF.capMs, base * 2) };
  }

  /** 是否已过退避窗口（alarm 兜底唤醒时用，避免刷连接错误）。 */
  function shouldAttempt(now, lastAttemptAt, windowMs) {
    return Number(now) - Number(lastAttemptAt || 0) >= Number(windowMs || 0);
  }

  // ───────────────────────── 界面文案 ─────────────────────────

  const STRINGS = Object.freeze({
    zh: Object.freeze({
      label: '伴读',
      region: '伴读讲解',
      dragHint: '拖动可移动',
      prev: '上一步',
      next: '下一步',
      done: '完成',
      end: '结束',
      ack: '知道了',
      badgeConnected: 'CPM-o 浏览器伴读：已连接',
      badgeDisconnected: 'CPM-o 浏览器伴读：未连接（CPM-o Desktop 没在运行或没启用伴读，会自动重连）',
      badgeUnconfigured:
        'CPM-o 浏览器伴读：尚未配置。请在 CPM-o Desktop 的「设置 › 浏览器伴读」点「导出扩展」，再到 chrome://extensions 重新加载本扩展',
    }),
    en: Object.freeze({
      label: 'Read-along',
      region: 'Read-along guide',
      dragHint: 'Drag to move',
      prev: 'Back',
      next: 'Next',
      done: 'Done',
      end: 'End',
      ack: 'Got it',
      badgeConnected: 'CPM-o Read-along: connected',
      badgeDisconnected: 'CPM-o Read-along: not connected (CPM-o Desktop is not running or read-along is off; retrying)',
      badgeUnconfigured:
        'CPM-o Read-along: not configured. In CPM-o Desktop, open Settings › Browser reading companion and click "Export extension", then reload this extension in chrome://extensions',
    }),
  });

  /** navigator.language 以 zh 开头 → 中文，其余英文。 */
  function pickLang(language) {
    return typeof language === 'string' && language.trim().toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }

  function stringsFor(language) {
    return STRINGS[pickLang(language)];
  }

  /** 步骤计数「2 / 5」（index 从 0 起）。 */
  function formatCounter(index, total) {
    return `${(toInt(index) || 0) + 1} / ${Math.max(0, toInt(total) || 0)}`;
  }

  const api = Object.freeze({
    PROTOCOL_VERSION,
    EXTENSION_ERROR_CODES,
    CONTENT_ACTIONS,
    BACKGROUND_ACTIONS,
    USER_EVENT_NAMES,
    CLOSE,
    LIMITS,
    BACKOFF,
    STRINGS,
    normalizeSpace,
    truncate,
    clip,
    toInt,
    parseBlockId,
    isBlockId,
    optionalBlock,
    parseBlockList,
    flag,
    clampPage,
    isErrorCode,
    makeError,
    toErrorPayload,
    clampIndex,
    defaultNote,
    normalizeSteps,
    buildAutoSteps,
    createTour,
    tourCurrent,
    tourIsLast,
    tourNext,
    tourPrev,
    tourGoto,
    tourEnd,
    tourSnapshot,
    tourControl,
    userTourAction,
    isRestrictedUrl,
    isHttpUrl,
    backoffAfterClose,
    shouldAttempt,
    pickLang,
    stringsFor,
    formatCounter,
  });

  if (typeof module === 'object' && module && module.exports) module.exports = api;
  else root.__cpmoReadingCore = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
