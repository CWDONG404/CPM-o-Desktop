/**
 * 指令操作覆盖层入口（overlay.html → 本文件；Tauri 透明点击穿透窗口的 Web 内容，每个显示器一层）。
 * - 读 location.search 的 ox/oy/w/h 换算本显示器坐标（本地 = 全局 - (ox, oy)）；视口 CSS 像素 = 点；
 * - 单 canvas 按 devicePixelRatio 缩放，requestAnimationFrame 循环：有内容才跑（presence 开着在呼吸 / 关闭后淡出段 / 还有 ring/hint/ink）；
 * - 连 /ws/cua-overlay（OverlayLink：open 发 ready、断开 0.5s→5s 退避重连），下行事件过 overlayState reducer 后渲染；
 * - prefers-reduced-motion 跟随系统切换（不飞行 / 不抖动 / 直接显示）；
 * - 不接任何鼠标键盘事件（窗口本身穿透）。
 */
import {
  applyOverlayEvent,
  createOverlayLayout,
  createOverlayState,
  overlayNeedsFrame,
  pruneExpired,
  type OverlayLayout,
  type OverlayState,
} from './overlayState';
import { OverlayLink, buildOverlayWsUrl, type OverlaySocketLike } from './overlaySocket';
import { drawOverlayFrame } from './render';
import './styles.css';

function readReduceMotion(): boolean {
  if (typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function boot(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;

  let reduceMotion = readReduceMotion();
  let layout: OverlayLayout = createOverlayLayout(window.location.search, window.innerWidth, window.innerHeight, reduceMotion);
  let state: OverlayState = createOverlayState(performance.now());
  let dpr = Math.max(1, window.devicePixelRatio || 1);
  let rafId: number | null = null;

  const drawNow = (): void => {
    const now = performance.now();
    state = pruneExpired(state, now);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawOverlayFrame(ctx, state, now, layout);
  };

  const scheduleFrame = (): void => {
    if (rafId !== null) return;
    rafId = window.requestAnimationFrame(tick);
  };

  const tick = (): void => {
    rafId = null;
    drawNow();
    if (overlayNeedsFrame(state, performance.now())) scheduleFrame();
  };

  const resize = (): void => {
    dpr = Math.max(1, window.devicePixelRatio || 1);
    const width = window.innerWidth;
    const height = window.innerHeight;
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
    layout = { ...layout, width, height, reduceMotion };
    drawNow();
  };

  const link = new OverlayLink({
    createSocket: () => new WebSocket(buildOverlayWsUrl(window.location)) as unknown as OverlaySocketLike,
    onEvent: (event) => {
      const now = performance.now();
      state = pruneExpired(applyOverlayEvent(state, event, now, layout), now);
      scheduleFrame();
    },
  });

  window.addEventListener('resize', resize);
  if (typeof window.matchMedia === 'function') {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = (event: MediaQueryListEvent): void => {
      reduceMotion = event.matches;
      layout = { ...layout, reduceMotion };
      scheduleFrame();
    };
    if (typeof media.addEventListener === 'function') media.addEventListener('change', onChange);
    else if (typeof media.addListener === 'function') media.addListener(onChange);
  }

  resize();
  drawNow();
  link.start();
}

const canvas = document.getElementById('overlay-canvas');
if (canvas instanceof HTMLCanvasElement) boot(canvas);
