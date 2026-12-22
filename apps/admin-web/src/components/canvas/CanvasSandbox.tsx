/**
 * 自定义画布沙盒（KUI CustomRenderer 机制重写，修其安全组合）：
 * - iframe srcDoc + sandbox="allow-scripts"（**绝不加 allow-same-origin**——两者齐开等于没有沙盒）；
 * - 数据只经 postMessage 注入（nonce 握手 + e.source 校验），不拼进文档 → 渲染代码与数据分离，
 *   update_canvas 只重发数据不重建 iframe（模板经 CANVAS.onData 收更新）；
 *   重发只认 dataVersion（show/update 才递增）——用户提交的回声绝不触发 onData（防模板自重置）；
 * - 运行时 API：CANVAS.data / CANVAS.onData(cb) / CANVAS.emit(action,payload) / CANVAS.height(px)；
 *   data-action 点击与 form 提交自动捕获；window.onerror → emit('error')（core 侧每画布只回流一条）；
 * - **运行闸**（paused prop → {t:'run'}）：沙盒内 requestAnimationFrame/setInterval 被垫片接管，
 *   暂停时回调挂起、恢复时续跑，CSS 动画同步 animation-play-state——演示/游戏不会在对话页上
 *   一直动（宿主策略：滚出视口/弹窗接管/结束定格/手动暂停，见 CustomCanvasHost）；
 * - 小游戏/演示：点击画布后键盘事件天然进 iframe（焦点在内），游戏循环在沙盒内自足，
 *   只把语义事件（得分/结束/选择）emit 上行；action==='submit' 视为最终提交（宿主据此定格）。
 * 启动脚本在 <head>（垫片与 CANVAS API 先于用户代码可用——html 内联 <script> 也能直接用）。
 * - **模板 js 等首批数据到了再执行**：工具说明叫模型「只从 CANVAS.data 读数据」，模型常在脚本顶层直接读，
 *   而数据要等握手（ready → data）后才到——以前顶层读到 null 就抛错、画面只剩一行报错。现在 js 以字符串内嵌，
 *   首个 data 消息到达后动态插入 <script> 执行（仍在全局作用域，onclick="fn()" 这类内联事件照常可用）；
 *   之后的数据更新照旧只经 CANVAS.onData 送达。html 里自带的内联 <script> 不受影响（仍按文档顺序立即执行）。
 */
import React from 'react';
import { BORDER_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

const MIN_HEIGHT = 120;
const MAX_HEIGHT = 1600;
const DEFAULT_HEIGHT = 320;
/** iframe → 父窗消息标记（配合 nonce 与 e.source 三重校验）。 */
const CHANNEL = 'cpm-canvas';

export interface CanvasSandboxProps {
  code: { html: string; css?: string; js?: string; height?: number };
  data: unknown;
  /** 数据变更信号（spec.dataVersion；变化时向沙盒重发数据，不重建 iframe）。 */
  dataVersion: number;
  /** 运行闸：true=挂起沙盒内 rAF/interval/CSS 动画（宿主按可见性/定格策略控制）。 */
  paused?: boolean;
  /** 全屏：iframe 铺满父容器高度（父级须是给定高度的 flex 列），模板 CANVAS.height() 的请求此时不生效（退出全屏照常）。 */
  fill?: boolean;
  onEvent?: (action: string, payload: unknown) => void;
}

/** 内联 <script> 里安全的 JS 字符串字面量（转义所有 <，杜绝用户代码里的 </script> 提前结束脚本）。 */
function inlineScriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

/** 握手后迟迟等不到数据时的兜底：照样执行模板 js（正常握手几毫秒内就会收到 data）。 */
const USER_JS_FALLBACK_MS = 2000;

function buildSrcDoc(code: CanvasSandboxProps['code'], nonce: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif; padding: 12px; }
  html.__cpm-paused *, html.__cpm-paused *::before, html.__cpm-paused *::after { animation-play-state: paused !important; }
  ${code.css ?? ''}
</style>
<script>
(function () {
  var NONCE = ${JSON.stringify(nonce)};
  var listeners = [];
  function post(t, extra) {
    var message = { source: ${JSON.stringify(CHANNEL)}, nonce: NONCE, t: t };
    for (var key in extra) message[key] = extra[key];
    parent.postMessage(message, '*');
  }
  // ── 运行闸：rAF/interval 垫片（暂停时挂起回调，恢复续跑；CSS 动画走 __cpm-paused 类） ──
  var paused = false;
  var pendingRaf = [];
  var rawRaf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = function (cb) {
    if (paused) { pendingRaf.push(cb); return -1; }
    return rawRaf(function (ts) {
      if (paused) { pendingRaf.push(cb); return; }
      cb(ts);
    });
  };
  var rawSetInterval = window.setInterval.bind(window);
  window.setInterval = function (fn, delay) {
    var extra = [].slice.call(arguments, 2);
    if (typeof fn !== 'function') return rawSetInterval(fn, delay);
    return rawSetInterval(function () { if (!paused) fn.apply(null, extra); }, delay);
  };
  function setPaused(next) {
    paused = next === true;
    document.documentElement.classList.toggle('__cpm-paused', paused);
    if (!paused) {
      var queue = pendingRaf.splice(0);
      for (var i = 0; i < queue.length; i++) rawRaf(queue[i]);
    }
  }
  // ── 模板 js：等首批数据到了再在全局作用域执行（顶层直接读 CANVAS.data 也拿得到） ──
  var USER_JS = ${inlineScriptString(code.js ?? '')};
  var userStarted = false;
  function startUserCode() {
    if (userStarted) return;
    userStarted = true;
    if (USER_JS === '') return;
    var script = document.createElement('script');
    script.textContent = USER_JS;
    document.body.appendChild(script);
  }
  // ── 画布运行时 API ──
  window.CANVAS = {
    data: null,
    onData: function (cb) {
      listeners.push(cb);
      if (window.CANVAS.data !== null) { try { cb(window.CANVAS.data); } catch (e) {} }
    },
    emit: function (action, payload) { post('emit', { action: String(action), payload: payload }); },
    height: function (px) { post('height', { px: Number(px) }); }
  };
  window.addEventListener('message', function (event) {
    var d = event.data;
    if (!d || d.source !== ${JSON.stringify(CHANNEL)} || d.nonce !== NONCE) return;
    if (d.t === 'run') { setPaused(d.value !== true); return; }
    if (d.t !== 'data') return;
    window.CANVAS.data = d.data;
    for (var i = 0; i < listeners.length; i++) { try { listeners[i](d.data); } catch (e) {} }
    // 首批数据：再执行模板 js（它在顶层注册的 onData 会因 data 已就绪立即回调一次，不会和上面的循环重复）
    startUserCode();
  });
  window.onerror = function (msg, src, line) { post('emit', { action: 'error', payload: { message: String(msg), line: line } }); };
  document.addEventListener('click', function (event) {
    var el = event.target && event.target.closest ? event.target.closest('[data-action]') : null;
    if (el) window.CANVAS.emit(el.getAttribute('data-action'), el.getAttribute('data-value') || el.textContent);
  });
  document.addEventListener('submit', function (event) {
    event.preventDefault();
    var values = {};
    new FormData(event.target).forEach(function (value, key) { values[key] = value; });
    window.CANVAS.emit('form_submit', values);
  });
  function announceReady() {
    post('ready', {});
    setTimeout(startUserCode, ${USER_JS_FALLBACK_MS});
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', announceReady);
  } else {
    announceReady();
  }
})();
</script>
</head>
<body>
${code.html}
</body>
</html>`;
}

export function CanvasSandbox({ code, data, dataVersion, paused = false, fill = false, onEvent }: CanvasSandboxProps) {
  const iframeRef = React.useRef<HTMLIFrameElement>(null);
  const readyRef = React.useRef(false);
  const [height, setHeight] = React.useState(code.height ?? DEFAULT_HEIGHT);
  const [errorLine, setErrorLine] = React.useState<string | null>(null);
  // nonce 与 srcDoc 只随代码变化重建；数据更新走 postMessage（分离契约的落点）
  const nonce = React.useMemo(() => Math.random().toString(36).slice(2) + Date.now().toString(36), [code]);
  const srcDoc = React.useMemo(() => buildSrcDoc(code, nonce), [code, nonce]);

  const latest = React.useRef({ data, onEvent, paused });
  latest.current = { data, onEvent, paused };

  const postToFrame = React.useCallback(
    (message: Record<string, unknown>): void => {
      const frame = iframeRef.current;
      if (frame?.contentWindow == null || !readyRef.current) return;
      // sandbox 无 allow-same-origin → iframe 是 opaque origin，targetOrigin 只能 '*'；
      // 内容是我们自建的 srcDoc + nonce 校验，无第三方窗口可截获
      frame.contentWindow.postMessage({ source: CHANNEL, nonce, ...message }, '*');
    },
    [nonce],
  );

  React.useEffect(() => {
    readyRef.current = false;
    setErrorLine(null);
    setHeight(code.height ?? DEFAULT_HEIGHT);
    const handler = (event: MessageEvent): void => {
      const frame = iframeRef.current;
      if (frame === null || event.source !== frame.contentWindow) return;
      const message = event.data as { source?: unknown; nonce?: unknown; t?: unknown; action?: unknown; payload?: unknown; px?: unknown } | null;
      if (message === null || message.source !== CHANNEL || message.nonce !== nonce) return;
      if (message.t === 'ready') {
        readyRef.current = true;
        postToFrame({ t: 'data', data: latest.current.data });
        postToFrame({ t: 'run', value: !latest.current.paused });
        return;
      }
      if (message.t === 'height' && typeof message.px === 'number' && Number.isFinite(message.px)) {
        setHeight(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(message.px))));
        return;
      }
      if (message.t === 'emit' && typeof message.action === 'string' && message.action !== '') {
        if (message.action === 'error') {
          const payload = message.payload as { message?: unknown; line?: unknown } | null;
          setErrorLine(`代码报错：${String(payload?.message ?? '未知错误')}${typeof payload?.line === 'number' ? `（行 ${payload.line}）` : ''}`);
        }
        latest.current.onEvent?.(message.action, message.payload);
      }
    };
    window.addEventListener('message', handler);
    return () => window.removeEventListener('message', handler);
  }, [nonce, postToFrame, code]);

  // 数据版本变化：向沙盒重发（iframe 不重建，CANVAS.onData 接手）；用户事件回声不动 dataVersion
  React.useEffect(() => {
    postToFrame({ t: 'data', data: latest.current.data });
  }, [dataVersion, postToFrame]);

  // 运行闸同步（宿主策略：可见性/弹窗接管/结束定格/手动暂停）
  React.useEffect(() => {
    postToFrame({ t: 'run', value: !paused });
  }, [paused, postToFrame]);

  return (
    <div style={{ minWidth: 0, ...(fill ? { flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' } : {}) }}>
      <iframe
        ref={iframeRef}
        title="canvas-sandbox"
        sandbox="allow-scripts"
        srcDoc={srcDoc}
        style={{
          width: '100%',
          ...(fill ? { flex: '1 1 0', minHeight: MIN_HEIGHT } : { height }),
          border: `1px solid ${BORDER_SUBTLE}`,
          borderRadius: 10,
          background: '#fff',
          display: 'block',
        }}
      />
      {errorLine !== null && (
        <div style={{ marginTop: 6, fontSize: 11.5, color: TEXT_SECONDARY }}>
          ⚠ {errorLine} · 已通知后台修复
        </div>
      )}
    </div>
  );
}
