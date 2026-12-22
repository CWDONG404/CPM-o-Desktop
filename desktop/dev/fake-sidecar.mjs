#!/usr/bin/env node
// 假 sidecar：不依赖 packages/ 的任何代码，只按契约说话，用来单独测桌面壳。
//
//   CPM_DESKTOP_NODE=$(command -v node) \
//   CPM_DESKTOP_ENTRY=$PWD/desktop/dev/fake-sidecar.mjs \
//   CPM_DESKTOP_PAYLOAD=$PWD/desktop/dev \
//   CPM_HARNESS_HOME=/tmp/cpm-desktop-dev \
//   FAKE_MODE=ok  "desktop/src-tauri/target/debug/bundle/macos/CPM-o Desktop.app/Contents/MacOS/cpm-harness"
//
// 或者 bash desktop/dev/run-fake.sh <模式>（会先打一个 debug .app，并用 open --env 启动，TCC 按 App 本身归属）。
//
// FAKE_MODE：
//   ok              默认：打印 ready 行，起一个本地页面（麦克风测试 / 复制粘贴 / 退出按钮 / 下载 / 外链）
//   fatal           打印一行 [cpm-harness:fatal] 后以退出码 3 退出
//   fatal-once      第一次按 fatal 失败，之后（重试）正常就绪——用 $CPM_HARNESS_HOME/.fake-fatal-once 记次
//   exit            不握手，直接以退出码 2 退出
//   hang            永不握手（测 60 秒超时）
//   crash-after:N   就绪 N 秒后以退出码 1 退出（测「就绪后非 0 → 回启动页 +『重启』」）
//   exit0-after:N   就绪 N 秒后以退出码 0 退出（测「就绪后 0 → 壳也退出」）
//   stubborn        就绪后无视 stdin EOF 与 SIGTERM（测壳 5 秒后强杀进程组）
// FAKE_GRANDCHILD=1  额外拉一个 sleep 子进程（测强杀时连子进程一起带走）
// FAKE_READY_DELAY_MS 就绪前延迟（默认 800ms，让启动页露个脸）
//
// 外观（契约 v2，和真 sidecar 一样在 ready 行之前先打一行 `[cpm-harness:appearance] {"theme":…,"appearance":…}`，之后变化才打）：
//   FAKE_APPEARANCE=standard|glass|none   启动时的外观（默认 standard；none = 不打外观行，模拟不懂这个契约的旧 sidecar）
//   FAKE_SCHEME=light|dark|none           启动时的配色明暗（默认 light；none = 行里不带 appearance 字段，模拟 v1 的 sidecar）
//   FAKE_APPEARANCE_TOGGLES=N             就绪后来回切 N 次（FAKE_APPEARANCE_INTERVAL_MS 间隔，默认 150）：
//   FAKE_TOGGLE_KIND=theme|scheme         切的是 glass / standard（默认）还是 light / dark
//   FAKE_PAGE_RELOAD=1                    页面像真前端一样：收到的 theme 与首帧不同就自己整页重载一次（测壳的重载与前端的重载叠加不循环）
//   PUT /api/v1/config/appearance  body {"values":{"theme":"glass","palette":"cyber"}}   和真服务同一个接口：手动切换（curl 或页面按钮）
// 页面模拟前端的承诺：只有 window.__CPM_SHELL_APPEARANCE__.material !== 'none' 才把背景变透明，并在顶部 titlebarInset 放拖动条；
// 文档开始时拿到的状态（壳注入的 WKUserScript）回报成 `report boot-appearance`，最近一次事件的 detail 记在 window.__fakeShellEvent。
// 原生玻璃：页面自己的 <style> 里给 #native-probe 写了 -apple-visual-effect——只有解析样式表时壳已经打开原生玻璃开关，
// 这条声明才留得下来。载入时回报 `report boot-native: {"supports":…,"parsed":…}`，window.__nativeProbe() 供壳的自测随时读 parsed。

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';

let mode = process.env.FAKE_MODE || 'ok';
if (mode === 'fatal-once') {
  const marker = path.join(process.env.CPM_HARNESS_HOME || '/tmp', '.fake-fatal-once');
  if (fs.existsSync(marker)) {
    mode = 'ok';
  } else {
    fs.writeFileSync(marker, String(Date.now()));
    mode = 'fatal';
  }
}
const readyDelay = Number(process.env.FAKE_READY_DELAY_MS ?? 800);
const log = (...a) => console.log('[fake]', ...a);
const stubborn = mode === 'stubborn';

const APPEARANCE_PREFIX = '[cpm-harness:appearance]';
const initialAppearance = process.env.FAKE_APPEARANCE ?? 'standard';
const schemeMode = process.env.FAKE_SCHEME ?? 'light';
/** 与 core 的 DARK_PALETTE_IDS 同口径（PUT 里带 palette 时据此折算明暗）。 */
const DARK_PALETTES = ['cyber', 'nebula'];
let lastAppearance;
let lastScheme = schemeMode === 'dark' ? 'dark' : 'light';
let lastKey;
/** 与真 sidecar 同口径：theme 只认 glass，其余 standard；明暗只认 dark，其余 light；与上次相同不打。返回是否打了。 */
function announceAppearance(theme, scheme, why) {
  if (initialAppearance === 'none') return false;
  const t = theme === 'glass' ? 'glass' : 'standard';
  const a = scheme === 'dark' ? 'dark' : 'light';
  const key = `${t}/${a}`;
  if (key === lastKey) return false;
  lastKey = key;
  lastAppearance = t;
  lastScheme = a;
  const line = schemeMode === 'none' ? { theme: t } : { theme: t, appearance: a };
  console.log(`${APPEARANCE_PREFIX} ${JSON.stringify(line)}`);
  if (why) log(`外观 → ${t} / ${a}（${why}）`);
  return true;
}

log(`pid=${process.pid} node=${process.version} mode=${mode} argv=${JSON.stringify(process.argv.slice(2))}`);
log(`cwd=${process.cwd()}`);
for (const k of ['CPM_DESKTOP', 'CPM_DESKTOP_APP', 'CPM_DESKTOP_SHELL_PID', 'CPM_DESKTOP_RESOURCES', 'CPM_DESKTOP_SHELL_FEATURES', 'CPM_HARNESS_HOME', 'PATH']) {
  log(`${k}=${process.env[k] ?? '<未设置>'}`);
}
console.error('[fake] 这是一行 stderr（壳应记成 [err]）');

if (process.argv.includes('--watch-stdin')) {
  process.stdin.on('end', () => {
    if (stubborn) {
      log('stdin EOF（stubborn：假装没看见）');
      return;
    }
    log('stdin EOF → 退出');
    process.exit(0);
  });
  process.stdin.resume();
}
process.on('SIGTERM', () => {
  if (stubborn) return log('SIGTERM（stubborn：忽略）');
  log('SIGTERM → 退出');
  process.exit(0);
});

if (process.env.FAKE_GRANDCHILD === '1') {
  const c = spawn('/bin/sleep', ['1000'], { stdio: 'ignore' });
  log(`grandchild sleep pid=${c.pid}`);
}

if (mode === 'fatal') {
  setTimeout(() => {
    console.log('[cpm-harness:fatal] 端口 46100 被占用，且无法改用随机端口（假 sidecar 模拟的致命错误）');
    process.exit(3);
  }, readyDelay);
} else if (mode === 'exit') {
  setTimeout(() => {
    console.error('Error: Cannot find module \'better-sqlite3\'（假 sidecar 模拟的启动崩溃）');
    process.exit(2);
  }, readyDelay);
} else if (mode === 'hang') {
  log('hang：永不握手');
  setInterval(() => {}, 1 << 30);
} else {
  startServer();
}

function page() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>fake sidecar</title>
<script>
 (function(){
   var root = document.documentElement, boot = window.__CPM_SHELL_APPEARANCE__;
   var selfReload = ${process.env.FAKE_PAGE_RELOAD === '1' ? 'true' : 'false'}, reloading = false;
   window.__fakeShellEvents = 0;
   // sendBeacon：页面马上要重载 / 被壳导航走时 fetch 会被取消，beacon 不会（服务端照样按 JSON 解析正文）
   function send(k, v){
     var body = JSON.stringify({k:k, v:v});
     if (navigator.sendBeacon && navigator.sendBeacon('/api/report', body)) return;
     fetch('/api/report', {method:'POST', headers:{'content-type':'application/json'}, body: body});
   }
   function apply(s){
     var glass = !!(s && s.material && s.material !== 'none');
     root.classList.toggle('glass', glass);
     root.classList.toggle('dark', !!(s && s.appearance === 'dark'));
     root.style.setProperty('--inset', (glass && s.titlebarInset > 0 ? s.titlebarInset : 0) + 'px');
     var el = document.getElementById('shell-state'); if (el) el.textContent = JSON.stringify(s === undefined ? null : s);
   }
   // 这份文档的样式表是不是在原生玻璃开关打开时解析的（开关后开的话，<style> 里的 -apple-visual-effect 早被丢掉了）
   window.__nativeProbe = function(){
     var p = document.getElementById('native-probe');
     return !!p && getComputedStyle(p).getPropertyValue('-apple-visual-effect').indexOf('-apple-system') === 0;
   };
   apply(boot);
   window.addEventListener('cpm-shell-appearance', function(e){
     window.__fakeShellEvent = e.detail; window.__fakeShellEvents++; apply(e.detail);
     // 模拟真前端：风格与首帧不同就整页重载一次（颜色常量在模块载入时解析）；重载后首帧就是新值，不会再重载
     if (selfReload && !reloading && e.detail && boot && e.detail.theme !== boot.theme) {
       reloading = true;
       send('page-reload', boot.theme + ' → ' + e.detail.theme);
       location.reload();
     }
   });
   document.addEventListener('DOMContentLoaded', function(){
     apply(window.__CPM_SHELL_APPEARANCE__);
     var supports = !!(window.CSS && CSS.supports && CSS.supports('-apple-visual-effect', '-apple-system-glass-material'));
     send('boot-native', JSON.stringify({supports: supports, parsed: window.__nativeProbe()}));
   });
   send('boot-appearance', JSON.stringify(boot === undefined ? null : boot));
 })();
</script>
<style>
 #native-probe{-apple-visual-effect:-apple-system-glass-material;position:fixed;right:14px;bottom:14px;width:72px;height:28px;border-radius:14px}
 body{font:14px/1.6 "PingFang SC",-apple-system,sans-serif;background:#F5F4EF;color:#29261B;margin:40px}
 html.glass, html.glass body{background:transparent}
 html.glass body{margin-top:calc(40px + var(--inset, 0px))}
 html.glass .card{background:rgba(250,249,245,.72)}
 .drag{position:fixed;top:0;left:0;right:0;height:var(--inset, 0px);z-index:10}
 html.dark body{background:#0B0F19;color:#E6EBF5} html.dark.glass body{background:transparent}
 html.dark .card, html.dark button{background:#121826;border-color:#253047;color:#E6EBF5} html.dark.glass .card{background:rgba(18,24,38,.66)}
 h1{font:600 22px "Songti SC",serif} button{margin:4px 6px 4px 0;padding:6px 14px;border-radius:8px;border:1px solid #E8E6DC;background:#FAF9F5;cursor:pointer}
 .card{background:#FAF9F5;border:1px solid #E8E6DC;border-radius:12px;padding:14px 18px;margin:14px 0}
 textarea,input{width:420px;font:13px ui-monospace,Menlo,monospace;padding:6px;border:1px solid #E8E6DC;border-radius:6px}
 code{background:#F0EEE6;padding:1px 5px;border-radius:4px}
</style></head><body>
<div class="drag" data-tauri-drag-region></div>
<div id="native-probe" aria-hidden="true"></div>
<h1>假 sidecar（desktop/dev/fake-sidecar.mjs）</h1>
<div>模式 <code>${mode}</code> · pid <code>${process.pid}</code> · ${new Date().toLocaleString('zh-CN')}</div>
<div class="card"><b>麦克风</b><br>
 <button id="mic">getUserMedia({audio:true})</button> <span id="mic-result">未测试</span></div>
<div class="card"><b>复制粘贴（编辑菜单）</b><br>
 <textarea id="copy-src" rows="2">CPM 自测：复制粘贴 OK 42</textarea><br>
 <input id="paste-dst" placeholder="在这里 ⌘V"><div id="selftest"></div></div>
<div class="card"><b>外观</b>（壳状态 <code id="shell-state">-</code>）<br>
 <button onclick="setTheme('glass')">液态玻璃</button> <button onclick="setTheme('standard')">标准</button>
 <button onclick="setPalette('cyber')">暗色配色</button> <button onclick="setPalette('ocean')">浅色配色</button></div>
<div class="card"><b>其他</b><br>
 <a href="/docs" target="_blank">target=_blank 链接（应在系统浏览器打开）</a> ·
 <a href="/download">下载一个文件（应存到「下载」并在 Finder 里选中）</a><br>
 <button onclick="fetch('/api/exit?code=0',{method:'POST'})">sidecar 退出(0)</button>
 <button onclick="fetch('/api/exit?code=1',{method:'POST'})">sidecar 崩溃(1)</button></div>
<script>
 function report(k, v){ fetch('/api/report', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({k:k, v:v})}); }
 function setTheme(t){ fetch('/api/v1/config/appearance', {method:'PUT', headers:{'content-type':'application/json'}, body: JSON.stringify({values:{theme:t}})}); }
 function setPalette(p){ fetch('/api/v1/config/appearance', {method:'PUT', headers:{'content-type':'application/json'}, body: JSON.stringify({values:{palette:p}})}); }
 window.__selftestDone = function(r){ document.getElementById('selftest').textContent = r; report('selftest', r); };
 async function mic(){
   var el = document.getElementById('mic-result');
   el.textContent = '请求中…（系统可能弹出授权框）';
   report('mic', 'secureContext=' + window.isSecureContext + ' mediaDevices=' + !!navigator.mediaDevices);
   try {
     var s = await navigator.mediaDevices.getUserMedia({audio:true});
     var t = s.getAudioTracks()[0];
     el.textContent = '成功：' + (t ? t.label : '(无轨道)');
     report('mic', 'ok track=' + (t ? t.label : '-'));
     s.getTracks().forEach(function(x){ x.stop(); });
   } catch (e) {
     el.textContent = '失败：' + e.name + ' ' + e.message;
     report('mic', 'error ' + e.name + ': ' + e.message);
   }
 }
 document.getElementById('mic').onclick = mic;
 report('page', 'loaded ' + location.href + ' ua=' + navigator.userAgent);
 if (location.search.indexOf('auto=mic') >= 0) mic();
</script></body></html>`;
}

function startServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method === 'POST' && url.pathname === '/api/report') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const { k, v } = JSON.parse(body);
          log(`report ${k}: ${v}`);
        } catch {
          log(`report (bad json): ${body}`);
        }
        res.end('ok');
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/exit') {
      const code = Number(url.searchParams.get('code') ?? 0);
      log(`页面要求退出，退出码 ${code}`);
      res.end('bye');
      setTimeout(() => process.exit(code), 100);
      return;
    }
    if (url.pathname === '/download') {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="cpm-fake-download.txt"');
      res.end(`fake sidecar 下载测试 ${new Date().toISOString()}\n`);
      return;
    }
    if (url.pathname === '/docs') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end('<h1>docs（应出现在系统浏览器里）</h1>');
      return;
    }
    if (req.method === 'PUT' && url.pathname === '/api/v1/config/appearance') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        // 与真服务一样只改带来的键：没带 theme 就保持当前风格，没带 palette 就保持当前明暗
        let values = {};
        try {
          values = JSON.parse(body)?.values ?? {};
        } catch {
          // 当什么都没改
        }
        const theme = values.theme ?? lastAppearance ?? 'standard';
        const scheme = values.palette === undefined ? lastScheme : DARK_PALETTES.includes(values.palette) ? 'dark' : 'light';
        const printed = announceAppearance(theme, scheme, 'PUT /api/v1/config/appearance');
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ code: 0, msg: 'ok', data: { theme: lastAppearance ?? 'standard', appearance: lastScheme, printed } }));
      });
      return;
    }
    if (url.pathname === '/api/v1/app/info') {
      res.setHeader('Content-Type', 'application/json');
      const features = process.env.CPM_DESKTOP_SHELL_FEATURES;
      res.end(JSON.stringify({ code: 0, msg: 'ok', data: { product: 'fake', pid: process.pid, shellFeatures: features ?? null } }));
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(page());
  });
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    setTimeout(() => {
      // 契约：外观行在 ready 行之前
      announceAppearance(initialAppearance, lastScheme, '启动');
      console.log(`[cpm-harness:ready] http://127.0.0.1:${port}/${process.env.FAKE_QUERY ?? ''}`);
      const toggles = Number(process.env.FAKE_APPEARANCE_TOGGLES ?? 0);
      if (toggles > 0) {
        const interval = Number(process.env.FAKE_APPEARANCE_INTERVAL_MS ?? 150);
        const kind = process.env.FAKE_TOGGLE_KIND === 'scheme' ? 'scheme' : 'theme';
        let i = 0;
        const timer = setInterval(() => {
          i += 1;
          const why = `来回切换 ${i}/${toggles}`;
          if (kind === 'scheme') announceAppearance(lastAppearance, lastScheme === 'dark' ? 'light' : 'dark', why);
          else announceAppearance(lastAppearance === 'glass' ? 'standard' : 'glass', lastScheme, why);
          if (i >= toggles) {
            clearInterval(timer);
            log(`外观来回切换 ${toggles} 次完成`);
          }
        }, interval);
      }
      const m = /^(crash-after|exit0-after):(\d+)$/.exec(mode);
      if (m) {
        const code = m[1] === 'crash-after' ? 1 : 0;
        setTimeout(() => {
          log(`${mode}：退出码 ${code}`);
          process.exit(code);
        }, Number(m[2]) * 1000);
      }
    }, readyDelay);
  });
}
