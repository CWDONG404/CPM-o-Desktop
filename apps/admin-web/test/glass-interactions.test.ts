/**
 * 玻璃档交互运行时（theme/glassInteractions.ts）的装卸与纪律：
 * - install 挂 5 个 passive（捕获阶段）指针监听，dispose 全部撤掉；空闲时不排任何 rAF / 定时器；
 * - 再次 install 先卸掉上一份；旧的 dispose 调了也不碰新的一份；
 * - pointermove：同一帧里多次移动只排一次 rAF，flush 时只给指针下那一个玻璃控件写 --mx / --my；非玻璃档、触摸什么都不做；
 * - dispose 取消还没跑的 rAF；
 * - Chromium 透镜（data-cpm-refraction=on）：悬停玻璃按钮按尺寸生成滤镜并缓存（同尺寸复用、隐藏 <svg> 只建一个），
 *   容器里的按钮与折射关闭时不生成；dispose 撤掉 <svg>。
 * 本仓库前端测试不带 DOM 环境：这里用最小的假 window / document（只实现运行时用到的那几个接口）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { LENS_TARGETS, NO_LENS, POINTER_TRACKED, glassInteractionStats, installGlassInteractions } from '../src/theme/glassInteractions';

type Listener = { fn: (event: unknown) => void; options: AddEventListenerOptions };

/** 只认 `.a.b` / `tag` 这种简单选择器（逗号分隔的列表）。 */
function simpleMatch(el: FakeElement, selectorList: string): boolean {
  return selectorList.split(',').some((raw) => {
    const part = raw.trim();
    if (part.startsWith('.')) return part.slice(1).split('.').every((cls) => el.classes.has(cls));
    return part === el.tagName;
  });
}

class FakeStyle {
  props = new Map<string, string>();
  cssText = '';
  transform = '';
  transformOrigin = '';
  width = '';
  height = '';
  setProperty(name: string, value: string): void {
    this.props.set(name, value);
  }
  getPropertyValue(name: string): string {
    return this.props.get(name) ?? '';
  }
  removeProperty(name: string): void {
    this.props.delete(name);
  }
}

class FakeElement {
  classes: Set<string>;
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  style = new FakeStyle();
  offsetWidth = 96;
  offsetHeight = 32;
  firstChild: FakeElement | null = null;
  constructor(
    public tagName: string,
    classes: string[] = [],
  ) {
    this.classes = new Set(classes);
  }
  get isConnected(): boolean {
    let node: FakeElement | null = this;
    while (node.parent !== null) node = node.parent;
    return node.tagName === 'html';
  }
  set innerHTML(markup: string) {
    this.firstChild = new FakeElement('filter');
    this.firstChild.attrs.set('data-markup', markup);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  appendChild(child: FakeElement): FakeElement {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  remove(): void {
    if (this.parent !== null) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node !== null) {
      if (simpleMatch(node, selector)) return node;
      node = node.parent;
    }
    return null;
  }
  getBoundingClientRect(): { left: number; top: number; width: number; height: number; right: number; bottom: number } {
    return { left: 100, top: 40, width: this.offsetWidth, height: this.offsetHeight, right: 100 + this.offsetWidth, bottom: 40 + this.offsetHeight };
  }
  querySelector(): FakeElement | null {
    return null;
  }
  querySelectorAll(): FakeElement[] {
    return [];
  }
}

class FakeWindow {
  listeners = new Map<string, Listener[]>();
  frames = new Map<number, FrameRequestCallback>();
  timers = new Map<number, () => void>();
  private nextId = 1;
  CSS = { supports: (): boolean => false };
  document: {
    documentElement: FakeElement;
    body: FakeElement;
    createElement: (tag: string) => unknown;
    createElementNS: (ns: string, tag: string) => FakeElement;
    querySelectorAll: () => FakeElement[];
  };
  root = new FakeElement('html');
  constructor() {
    const body = this.root.appendChild(new FakeElement('body'));
    this.root.setAttribute('data-cpm-theme', 'glass');
    this.root.setAttribute('data-cpm-refraction', 'off');
    this.document = {
      documentElement: this.root,
      body,
      createElement: (tag: string) =>
        tag === 'canvas'
          ? {
              width: 0,
              height: 0,
              getContext: () => ({ createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData: () => undefined }),
              toDataURL: () => 'data:image/png;base64,AAAA',
            }
          : new FakeElement(tag),
      createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
      querySelectorAll: () => [],
    };
  }
  addEventListener(type: string, fn: (event: unknown) => void, options: AddEventListenerOptions): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, options });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((entry) => entry.fn !== fn),
    );
  }
  dispatch(type: string, event: object): void {
    for (const entry of this.listeners.get(type) ?? []) entry.fn(event);
  }
  requestAnimationFrame(cb: FrameRequestCallback): number {
    const id = this.nextId++;
    this.frames.set(id, cb);
    return id;
  }
  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }
  setTimeout(cb: () => void): number {
    const id = this.nextId++;
    this.timers.set(id, cb);
    return id;
  }
  clearTimeout(id: number): void {
    this.timers.delete(id);
  }
  matchMedia(): { matches: boolean } {
    return { matches: false };
  }
  getComputedStyle(): { borderTopLeftRadius: string; getPropertyValue: () => string } {
    return { borderTopLeftRadius: '999px', getPropertyValue: () => '' };
  }
  flushFrames(): void {
    const pending = [...this.frames.values()];
    this.frames.clear();
    for (const cb of pending) cb(0);
  }
  listenerCount(): number {
    return [...this.listeners.values()].reduce((sum, list) => sum + list.length, 0);
  }
}

const env = (win: FakeWindow) => ({ win: win as unknown as Window, doc: win.document as unknown as Document });
const move = (target: FakeElement, x = 130, y = 52, pointerType = 'mouse') => ({ target, clientX: x, clientY: y, pointerType, pointerId: 1, button: 0 });

let cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

describe('installGlassInteractions', () => {
  it('装：5 个 passive 捕获监听、空闲不排帧不排定时器；卸：全部撤掉', () => {
    const win = new FakeWindow();
    const dispose = installGlassInteractions(env(win));
    expect([...win.listeners.keys()].sort()).toEqual(['pointercancel', 'pointerdown', 'pointermove', 'pointerover', 'pointerup']);
    for (const list of win.listeners.values()) for (const entry of list) expect(entry.options).toMatchObject({ passive: true, capture: true });
    expect(win.frames.size).toBe(0);
    expect(win.timers.size).toBe(0);
    dispose();
    expect(win.listenerCount()).toBe(0);
    expect(glassInteractionStats()).toBeNull();
  });

  it('再装一次先卸掉上一份；旧的 dispose 不碰新的', () => {
    const win = new FakeWindow();
    const first = installGlassInteractions(env(win));
    const second = installGlassInteractions(env(win));
    cleanup.push(second);
    expect(win.listenerCount()).toBe(5);
    first();
    expect(win.listenerCount()).toBe(5);
    second();
    expect(win.listenerCount()).toBe(0);
  });

  it('pointermove：一帧只排一次 rAF，flush 时只给指针下的玻璃控件写 --mx / --my', () => {
    const win = new FakeWindow();
    cleanup.push(installGlassInteractions(env(win)));
    const button = win.document.body.appendChild(new FakeElement('button', ['ant-btn', 'ant-btn-variant-outlined']));
    const label = button.appendChild(new FakeElement('span'));
    win.dispatch('pointermove', move(label, 130, 52));
    win.dispatch('pointermove', move(label, 140, 60));
    expect(win.frames.size).toBe(1);
    win.flushFrames();
    expect(button.style.getPropertyValue('--mx')).toBe('40px');
    expect(button.style.getPropertyValue('--my')).toBe('20px');
    expect(label.style.getPropertyValue('--mx')).toBe('');
    // 不在玻璃控件上：什么都不写
    const plain = win.document.body.appendChild(new FakeElement('div'));
    win.dispatch('pointermove', move(plain));
    win.flushFrames();
    expect(plain.style.props.size).toBe(0);
  });

  it('非玻璃档、触摸：不排帧', () => {
    const win = new FakeWindow();
    cleanup.push(installGlassInteractions(env(win)));
    const button = win.document.body.appendChild(new FakeElement('button', ['ant-btn']));
    win.dispatch('pointermove', move(button, 130, 52, 'touch'));
    expect(win.frames.size).toBe(0);
    win.root.setAttribute('data-cpm-theme', 'standard');
    win.dispatch('pointermove', move(button));
    expect(win.frames.size).toBe(0);
  });

  it('dispose 取消还没跑的 rAF', () => {
    const win = new FakeWindow();
    const dispose = installGlassInteractions(env(win));
    const button = win.document.body.appendChild(new FakeElement('button', ['ant-btn']));
    win.dispatch('pointermove', move(button));
    expect(win.frames.size).toBe(1);
    dispose();
    expect(win.frames.size).toBe(0);
  });

  it('Chromium 透镜：悬停按尺寸生成并缓存；容器里 / 折射关闭不生成；dispose 撤掉隐藏 <svg>', () => {
    const win = new FakeWindow();
    const dispose = installGlassInteractions(env(win));
    const body = win.document.body;
    const a = body.appendChild(new FakeElement('button', ['ant-btn', 'ant-btn-variant-outlined']));
    const b = body.appendChild(new FakeElement('button', ['ant-btn', 'ant-btn-variant-outlined']));
    // 折射关闭（WebKit / 原生玻璃）：不生成
    win.dispatch('pointerover', move(a));
    expect(a.style.getPropertyValue('--a2-rf')).toBe('');
    win.root.setAttribute('data-cpm-refraction', 'on');
    win.dispatch('pointerover', move(a));
    const value = a.style.getPropertyValue('--a2-rf');
    expect(value).toMatch(/^url\(#cpm-lens-[a-z0-9-]+\)$/i);
    win.dispatch('pointerover', move(b));
    expect(b.style.getPropertyValue('--a2-rf')).toBe(value);
    expect(glassInteractionStats()).toMatchObject({ filters: 1, maps: 1 });
    const svgs = body.children.filter((child) => child.tagName === 'svg');
    expect(svgs).toHaveLength(1);
    // 容器里的按钮不起透镜
    const bar = body.appendChild(new FakeElement('div', ['cpm-voicebar']));
    const inBar = bar.appendChild(new FakeElement('button', ['ant-btn', 'ant-btn-variant-outlined']));
    inBar.offsetWidth = 120;
    win.dispatch('pointerover', move(inBar));
    expect(inBar.style.getPropertyValue('--a2-rf')).toBe('');
    dispose();
    expect(body.children.filter((child) => child.tagName === 'svg')).toHaveLength(0);
  });
});

describe('选择器口径', () => {
  it('透镜只给玻璃按钮 / 通道胶囊；容器清单含语音栏、会话舱、弹层、表格、视频小窗', () => {
    expect(LENS_TARGETS).toContain('.cpm-channel-toggle');
    for (const container of ['.cpm-voicebar', '.cpm-dock-bar', '.cpm-prompt-card', '.ant-modal-content', '.ant-table', '.cpm-video-window']) expect(NO_LENS).toContain(container);
    for (const tracked of ['.ant-btn', '.cpm-lg-hl', '.cpm-channel-toggle', '.ant-switch', '.ant-segmented-item']) expect(POINTER_TRACKED).toContain(tracked);
  });
});
