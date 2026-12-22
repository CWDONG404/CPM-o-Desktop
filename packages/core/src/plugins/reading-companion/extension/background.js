// CPM-o 浏览器伴读：background service worker（MV3）。
//
// 职责：维护到本机 CPM-o Desktop 的 WebSocket（心跳、退避重连、用户在场时立即重连）；把命令路由到活动标签页的
// content script（标签页级命令 tabs_list / tab_activate / goto 自己处理）；把用户在气泡上的操作与页面跳转作为事件回传。
//
// MV3 生命周期：Chrome 116+ 活跃 WebSocket 的消息会延长 SW 存活；另用 20 s 心跳 + 30 s alarm 兜底（SW 被回收后由
// alarm 唤醒重连），用户切标签 / 切窗口时立即重连（2 s 去抖）。退避策略、地址判定、错误载荷都在 reading-core.js。
//
// config.js 由 CPM-o Desktop「导出扩展」生成（端口 / 令牌）；令牌为空 = 未导出的占位副本，不连接、角标显示「!」。

import { BRIDGE_PORT, BRIDGE_TOKEN } from './config.js';
import './reading-core.js';

const core = globalThis.__cpmoReadingCore;
const S = core.stringsFor(navigator.language);
const B = core.BACKOFF;
const L = core.LIMITS;

const KEEPALIVE_ALARM = 'cpmo-reading-keepalive';
const WATCH_KEY = 'cpmoWatchTabId';
const CONTENT_FILES = ['reading-core.js', 'content.js'];
const CSS_FILES = ['content.css'];
/** SW 刚被唤醒、连接还没建好时，用户点气泡产生的事件先排队（重连后补发）。 */
const PENDING_EVENT_MAX = 10;
const PENDING_EVENT_TTL_MS = 15000;

let ws = null;
let reconnectTimer = null;
let pingTimer = null;
/** 退避基数（连上重置）。 */
let delayMs = B.initialMs;
let lastAttemptAt = 0;
let lastWaitMs = 0;
/** 最近一次断开是被 core 拒绝（令牌错 / Origin 不对）：用户在场也不抢着重连，重试只会再被拒。 */
let lastCloseRejected = false;
const pendingEvents = [];

/** 有高亮 / 导览在展示的标签页（它跳转时通知 core 视觉已失效）；存 storage.session 扛住 SW 被回收。 */
let watchTabId = 0;
let watchDirty = false;
const watchLoaded = loadWatch();

function quiet(p) {
  if (p && typeof p.catch === 'function') p.catch(() => {});
}

function configured() {
  return typeof BRIDGE_TOKEN === 'string' && BRIDGE_TOKEN.length > 0;
}

/** 角标：ON 已连接 / OFF 未连接 / ! 未配置（占位 config.js）。 */
function setBadge(state) {
  const text = state === 'on' ? 'ON' : state === 'off' ? 'OFF' : '!';
  const color = state === 'on' ? '#2e9d63' : state === 'off' ? '#8a93a2' : '#d9822b';
  const title = state === 'on' ? S.badgeConnected : state === 'off' ? S.badgeDisconnected : S.badgeUnconfigured;
  try {
    quiet(chrome.action.setBadgeText({ text }));
    quiet(chrome.action.setBadgeBackgroundColor({ color }));
    quiet(chrome.action.setTitle({ title }));
  } catch (_e) {
    /* action API 不可用 */
  }
}

// ───────────────────────── 连接 ─────────────────────────

function isLive() {
  return !!ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING);
}

function clearReconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
}

function scheduleReconnect(waitMs) {
  clearReconnect();
  lastWaitMs = waitMs;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect(true);
  }, waitMs);
}

/** force=false（alarm 兜底）时遵守退避窗口与已排好的重连，避免刷连接错误。 */
function connect(force) {
  if (!configured()) {
    setBadge('unconfigured');
    return;
  }
  if (isLive()) return;
  if (!force && (reconnectTimer || !core.shouldAttempt(Date.now(), lastAttemptAt, lastWaitMs))) return;
  clearReconnect();
  lastAttemptAt = Date.now();
  let socket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${BRIDGE_PORT}/?token=${encodeURIComponent(BRIDGE_TOKEN)}`);
  } catch (_e) {
    onSocketClosed(0);
    return;
  }
  ws = socket;
  socket.onopen = () => {
    if (ws !== socket) return;
    delayMs = B.initialMs;
    lastCloseRejected = false;
    setBadge('on');
    sendFrame({
      type: 'hello',
      version: chrome.runtime.getManifest().version,
      protocol: core.PROTOCOL_VERSION,
      ua: navigator.userAgent,
    });
    clearInterval(pingTimer);
    pingTimer = setInterval(() => sendFrame({ type: 'ping' }), B.pingMs);
    flushEvents();
  };
  socket.onmessage = (e) => {
    if (ws === socket) void onFrame(e.data);
  };
  socket.onclose = (e) => {
    if (ws !== socket) return;
    ws = null;
    onSocketClosed(e && e.code);
  };
  socket.onerror = () => {
    /* onclose 会跟着触发 */
  };
}

function onSocketClosed(code) {
  setBadge('off');
  clearInterval(pingTimer);
  pingTimer = null;
  lastCloseRejected = code === core.CLOSE.badToken || code === core.CLOSE.forbiddenOrigin;
  const r = core.backoffAfterClose(delayMs, code);
  delayMs = r.nextDelayMs;
  scheduleReconnect(r.waitMs);
}

/**
 * 用户正在用浏览器（切标签 / 切窗口 / 点气泡）时立刻重连，不等退避窗口：SW 被回收后 alarm 最坏 30 s 才唤醒，
 * 抢在用户交互时连回来能吃掉绝大多数断档。2 s 内不重复；被 core 拒绝过就不抢（重试只会再被拒）。
 */
function connectOnUserActivity() {
  if (!configured() || isLive() || lastCloseRejected) return;
  if (!core.shouldAttempt(Date.now(), lastAttemptAt, B.userActivityDebounceMs)) return;
  delayMs = B.initialMs;
  connect(true);
}

function sendFrame(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch (_e) {
    return false;
  }
}

function deliverEvent(name, data) {
  if (sendFrame({ type: 'event', name, data })) return;
  pendingEvents.push({ name, data, at: Date.now() });
  while (pendingEvents.length > PENDING_EVENT_MAX) pendingEvents.shift();
  connectOnUserActivity();
}

function flushEvents() {
  const now = Date.now();
  while (pendingEvents.length) {
    const e = pendingEvents.shift();
    if (now - e.at <= PENDING_EVENT_TTL_MS) sendFrame({ type: 'event', name: e.name, data: e.data });
  }
}

async function onFrame(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_e) {
    return;
  }
  if (!msg || msg.type !== 'cmd') return;
  const id = msg.id;
  if (typeof id !== 'number' && typeof id !== 'string') return;
  const action = typeof msg.action === 'string' ? msg.action : '';
  const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
  try {
    const data = await handleCommand(action, args);
    sendFrame({ type: 'result', id, ok: true, data: data === undefined ? null : data });
  } catch (err) {
    sendFrame({ type: 'result', id, ok: false, error: core.toErrorPayload(err) });
  }
}

// ───────────────────────── 标签页 ─────────────────────────

async function lastFocusedNormalWindowId() {
  try {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
    return win && typeof win.id === 'number' ? win.id : null;
  } catch (_e) {
    return null;
  }
}

async function activeTab() {
  let [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || typeof tab.id !== 'number' || tab.id < 0) {
    // 最后聚焦的可能是 DevTools / 弹窗：退到最后聚焦的普通窗口
    const winId = await lastFocusedNormalWindowId();
    if (winId !== null) [tab] = await chrome.tabs.query({ active: true, windowId: winId });
  }
  if (!tab || typeof tab.id !== 'number' || tab.id < 0) throw core.makeError('no_active_tab', '');
  return tab;
}

function errText(err) {
  return core.clip(err && typeof err === 'object' && 'message' in err ? err.message : String(err), 200);
}

/** 发给 content script；没注入（扩展装好之前就开着的页面 / 扩展刚重新加载）就注入后重试一次。 */
async function sendToContent(tabId, payload) {
  try {
    const res = await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
    if (res !== undefined) return res;
  } catch (_e) {
    /* 接收端不存在：下面注入 */
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: CONTENT_FILES });
    await chrome.scripting.insertCSS({ target: { tabId }, files: CSS_FILES });
  } catch (err) {
    // 浏览器拒绝注入（错误页、未授权的 file://、未识别的内部页……）
    throw core.makeError('restricted_page', `inject_failed ${errText(err)}`);
  }
  const res = await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 });
  if (res === undefined) throw core.makeError('script_error', 'no_response');
  return res;
}

async function loadWatch() {
  try {
    const r = await chrome.storage.session.get(WATCH_KEY);
    const v = r && r[WATCH_KEY];
    if (!watchDirty && typeof v === 'number') watchTabId = v;
  } catch (_e) {
    /* storage.session 不可用 */
  }
}

async function setWatch(tabId) {
  watchDirty = true;
  watchTabId = tabId;
  try {
    await chrome.storage.session.set({ [WATCH_KEY]: tabId });
  } catch (_e) {
    /* storage.session 不可用 */
  }
}

async function routeToContent(action, args) {
  const tab = await activeTab();
  if (core.isRestrictedUrl(tab.url || '')) {
    throw core.makeError('restricted_page', `url=${core.truncate(tab.url || '', L.tabUrl)}`);
  }
  const res = await sendToContent(tab.id, { action, args });
  if (res && typeof res === 'object' && res.error) throw res.error;
  if (action === 'highlight' || action === 'tour') {
    await setWatch(tab.id);
  } else if (action === 'highlight_clear' || (action === 'tour_control' && res && res.ended)) {
    if (watchTabId === tab.id) await setWatch(0);
  }
  return res;
}

function parseTabId(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
  return n !== null && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

async function tabsList() {
  const [tabs, focusedWin] = await Promise.all([chrome.tabs.query({}), lastFocusedNormalWindowId()]);
  // 当前窗口的标签排前面（截到 30 个时不丢用户眼前的那些），窗口内顺序不变
  const ordered = tabs
    .map((t, i) => ({ t, i, w: t.windowId === focusedWin ? 0 : 1 }))
    .sort((a, b) => a.w - b.w || a.i - b.i)
    .map((x) => x.t);
  return ordered.slice(0, L.tabs).map((t) => ({
    id: t.id,
    title: core.truncate(t.title || '', L.tabTitle),
    url: core.truncate(t.url || t.pendingUrl || '', L.tabUrl),
    active: !!t.active,
  }));
}

async function tabActivate(args) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) throw core.makeError('bad_args', 'arg=tabId');
  let tab;
  try {
    tab = await chrome.tabs.update(tabId, { active: true });
  } catch (_e) {
    throw core.makeError('bad_args', `tabId=${tabId}`);
  }
  if (tab && typeof tab.windowId === 'number') {
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch (_e) {
      /* 聚焦窗口失败不影响结果 */
    }
  }
  return { ok: true, tabId };
}

async function gotoUrl(args) {
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  if (!core.isHttpUrl(url)) throw core.makeError('bad_args', 'arg=url');
  if (core.flag(args.newTab)) {
    const tab = await chrome.tabs.create({ url, active: true });
    return { tabId: tab.id };
  }
  const tab = await activeTab();
  await chrome.tabs.update(tab.id, { url });
  return { tabId: tab.id };
}

async function handleCommand(action, args) {
  switch (action) {
    case 'tabs_list':
      return tabsList();
    case 'tab_activate':
      return tabActivate(args);
    case 'goto':
      return gotoUrl(args);
    default:
      if (core.CONTENT_ACTIONS.indexOf(action) >= 0) return routeToContent(action, args);
      throw core.makeError('unknown_action', `action=${core.clip(action, 40)}`);
  }
}

// ───────────────────────── 事件 ─────────────────────────

// content script → core：只转发用户点气泡产生的三种事件
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== 'object' || msg.type !== 'event') return;
  if (!sender || sender.id !== chrome.runtime.id || !sender.tab) return;
  if (core.USER_EVENT_NAMES.indexOf(msg.name) < 0) return;
  const data = msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data) ? msg.data : {};
  if ((msg.name === 'tour_end' || msg.name === 'highlight_ack') && sender.tab.id === watchTabId) quiet(setWatch(0));
  deliverEvent(msg.name, data);
});

// 有高亮 / 导览的页面跳转或刷新：视觉已失效，通知 core
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!changeInfo || changeInfo.status !== 'loading') return;
  void watchLoaded.then(async () => {
    if (!watchTabId || tabId !== watchTabId) return;
    await setWatch(0);
    deliverEvent('page_changed', { url: (tab && (tab.url || tab.pendingUrl)) || changeInfo.url || '' });
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void watchLoaded.then(() => {
    if (watchTabId && tabId === watchTabId) return setWatch(0);
    return undefined;
  });
});

chrome.tabs.onActivated.addListener(connectOnUserActivity);
chrome.windows.onFocusChanged.addListener((winId) => {
  if (winId !== chrome.windows.WINDOW_ID_NONE) connectOnUserActivity();
});

// ───────────────────────── 保活 ─────────────────────────

quiet(chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: B.keepaliveMinutes }));
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === KEEPALIVE_ALARM) connect(false);
});
chrome.runtime.onStartup.addListener(() => connect(true));
chrome.runtime.onInstalled.addListener(() => connect(true));

// SW 每次冷启动都会跑到这里：先把角标校正为 OFF（SW 被强杀时 onclose 不执行，持久化的旧 ON 会一直挂着误导用户），
// 连上再置 ON；占位配置直接显示「!」。
setBadge(configured() ? 'off' : 'unconfigured');
connect(true);
