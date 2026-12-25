/**
 * 桌宠页 ⇄ Tauri 壳的命令桥 + 浏览器退化（契约 docs/desktop-pet.md §4 / §5；命令名、参数名、菜单 id、
 * window.__cpmPet 的方法名都以契约为准，一个字不改）。
 *
 * - 页面 → 壳：有 `window.__TAURI_INTERNALS__`（Tauri 远端页面，capability pet.json 授予九个 allow-*）时 invoke 九个命令；
 *   参数是扁平对象（与契约表逐字一致），坐标 / 尺寸取整后再发（Rust 侧可能声明成整数）。fire-and-forget 的命令吞掉错误只记一次日志。
 * - 壳 → 页面：只用 eval，页面在 `window.__cpmPet` 上挂 `{ onCursor(sx,sy,wx,wy), onCommand(cmd), onLayout() }`，
 *   本模块按订阅模式转发给组件（组件卸载即退订；没人订阅时丢弃）。
 * - 浏览器退化（直接打开 http://127.0.0.1:<port>/pet 做开发验证）：穿透 / 移动 / 拖动收尾 / 改尺寸 = no-op，
 *   pet_get_layout 用 window.screen 近似；右键菜单弹页内菜单（同一组 id，见 buildPetMenu）；
 *   显示主面板 / 打开对话页 / 桌宠设置用 window.open 同源地址（新标签），退出不显示；
 *   没有壳推光标流，就把页内 mousemove 当光标流转发（窗口坐标当屏幕坐标），视线跟随照样能看。
 */

import { pet as zhPet } from '../i18n/messages/zh-CN/pet';

/** pet_get_layout 的返回（逻辑像素；workArea = 窗口所在显示器；virtual* = 全部显示器工作区水平并集）。 */
export interface PetLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  workAreaX: number;
  workAreaY: number;
  workAreaW: number;
  workAreaH: number;
  virtualMinX: number;
  virtualMaxRight: number;
  scale: number;
}

export type PetPinMode = 'always_on_top' | 'desktop' | 'hidden';
export const PET_PIN_MODES: readonly PetPinMode[] = ['always_on_top', 'desktop', 'hidden'];

export function isPetPinMode(value: unknown): value is PetPinMode {
  return typeof value === 'string' && (PET_PIN_MODES as readonly string[]).includes(value);
}

/** pet_popup_menu 的参数（契约 §4）。 */
export interface PetMenuArgs {
  active: boolean;
  muted: boolean;
  speaking: boolean;
  mainVisible: boolean;
  pinMode: PetPinMode;
  scale: number;
  role: string;
  roles: Array<{ id: string; name: string }>;
  /** 桌宠模式（pet.mode）：带了才出「模式」子菜单（老壳不认这个参数时忽略，菜单照旧）。 */
  mode?: PetMode;
}

/** 桌宠模式（= core PET_MODES）：duplex = 语音对话；cua = 只操作电脑。 */
export type PetMode = 'duplex' | 'cua';
export const PET_MODES: readonly PetMode[] = ['duplex', 'cua'];

export function isPetMode(value: unknown): value is PetMode {
  return typeof value === 'string' && (PET_MODES as readonly string[]).includes(value);
}

/** 页面 → 壳命令名（契约 §4）。 */
export const PET_COMMAND = {
  setPassthrough: 'pet_set_passthrough',
  getLayout: 'pet_get_layout',
  moveTo: 'pet_move_to',
  dragEnd: 'pet_drag_end',
  setSize: 'pet_set_size',
  popupMenu: 'pet_popup_menu',
  showMain: 'pet_show_main',
  hideMain: 'pet_hide_main',
  quit: 'pet_quit',
} as const;

/** 右键菜单项 id（契约 §5；role:/scale:/pin: 为前缀 + 值）。 */
export const PET_MENU_ID = {
  toggleConversation: 'toggle-conversation',
  interrupt: 'interrupt',
  toggleMute: 'toggle-mute',
  toggleMain: 'toggle-main',
  openChat: 'open-chat',
  openSettings: 'open-settings',
  quit: 'quit',
} as const;
export const PET_MENU_ROLE_PREFIX = 'role:';
export const PET_MENU_SCALE_PREFIX = 'scale:';
export const PET_MENU_PIN_PREFIX = 'pin:';
/** 「模式」子菜单：mode:duplex / mode:cua（页面处理：写 pet.mode，进行中的对话先结束）。 */
export const PET_MENU_MODE_PREFIX = 'mode:';

/** 「大小」子菜单的档位（契约 §5；文案基准是中文，界面语言在 buildPetMenu 里按 words 覆盖）。 */
export const PET_MENU_SCALES: ReadonlyArray<{ value: number; label: string }> = [
  { value: 70, label: '小' },
  { value: 100, label: '中' },
  { value: 140, label: '大' },
  { value: 200, label: '特大' },
];

/** 右键菜单文案（messages/<locale>/pet.ts 的 menu 子树；不传 = zh-CN 基准，行为与中文版一字不差）。 */
export type PetMenuWords = typeof zhPet.menu;

/** 壳自己处理的菜单项（契约 §5「壳」）：页面 onCommand 收到也不处理；浏览器退化时由本模块用 window.open 兜底。 */
export const SHELL_HANDLED_MENU_IDS: readonly string[] = [PET_MENU_ID.toggleMain, PET_MENU_ID.openChat, PET_MENU_ID.openSettings, PET_MENU_ID.quit];

/** 主面板路由（pet_show_main.route：不带前导斜杠，壳拼成 <base>/<route>）。 */
export const PET_ROUTE_CHAT = 'chat';
export const PET_ROUTE_SETTINGS = 'settings?g=pet';

export type PetMenuItem =
  | { kind: 'item'; id: string; label: string; enabled: boolean; type?: 'checkbox' | 'radio'; checked?: boolean }
  | { kind: 'submenu'; label: string; items: PetMenuItem[] }
  | { kind: 'separator' };

/**
 * 菜单结构（契约 §5 的页面侧镜像；原生菜单由壳按 pet_popup_menu 参数自己建，这里只给浏览器退化的页内菜单用）。
 * native=false 时：退出不显示；「显示 / 隐藏主面板」恒为「显示主面板」（浏览器里没有可隐藏的主窗口，点了新标签打开主界面）。
 * words 缺省 = zh-CN 基准；界面语言不是中文时由调用方传当前语言的文案（原生菜单那边由壳按 desktop_report_locale 自己切）。
 */
export function buildPetMenu(args: PetMenuArgs, options: { native: boolean; words?: PetMenuWords }): PetMenuItem[] {
  const w = options.words ?? zhPet.menu;
  const sizeWord = (value: number): string =>
    value === 70 ? w.sizes.s70 : value === 100 ? w.sizes.s100 : value === 140 ? w.sizes.s140 : w.sizes.s200;
  const items: PetMenuItem[] = [
    { kind: 'item', id: PET_MENU_ID.toggleConversation, label: args.active ? w.endConversation : w.startConversation, enabled: true },
    { kind: 'item', id: PET_MENU_ID.interrupt, label: w.interrupt, enabled: args.speaking },
    { kind: 'item', id: PET_MENU_ID.toggleMute, label: args.muted ? w.unmute : w.mute, enabled: args.active, type: 'checkbox', checked: args.muted },
    { kind: 'separator' },
    {
      kind: 'item',
      id: PET_MENU_ID.toggleMain,
      label: options.native && args.mainVisible ? w.hideMain : w.showMain,
      enabled: true,
    },
    { kind: 'item', id: PET_MENU_ID.openChat, label: w.openChat, enabled: true },
    { kind: 'separator' },
    ...(args.mode !== undefined
      ? [
          {
            kind: 'submenu' as const,
            label: w.mode,
            items: [
              { kind: 'item' as const, id: `${PET_MENU_MODE_PREFIX}duplex`, label: w.modeDuplex, enabled: true, type: 'radio' as const, checked: args.mode === 'duplex' },
              { kind: 'item' as const, id: `${PET_MENU_MODE_PREFIX}cua`, label: w.modeCua, enabled: true, type: 'radio' as const, checked: args.mode === 'cua' },
            ],
          },
        ]
      : []),
    {
      kind: 'submenu',
      label: w.roles,
      items: args.roles.map((role) => ({
        kind: 'item' as const,
        id: `${PET_MENU_ROLE_PREFIX}${role.id}`,
        label: role.name,
        enabled: true,
        type: 'radio' as const,
        checked: role.id === args.role,
      })),
    },
    {
      kind: 'submenu',
      label: w.size,
      items: PET_MENU_SCALES.map((scale) => ({
        kind: 'item' as const,
        id: `${PET_MENU_SCALE_PREFIX}${scale.value}`,
        label: sizeWord(scale.value),
        enabled: true,
        type: 'radio' as const,
        checked: scale.value === args.scale,
      })),
    },
    {
      kind: 'submenu',
      label: w.pin,
      items: [
        { kind: 'item', id: `${PET_MENU_PIN_PREFIX}always_on_top`, label: w.pinAlwaysOnTop, enabled: true, type: 'radio', checked: args.pinMode === 'always_on_top' },
        { kind: 'item', id: `${PET_MENU_PIN_PREFIX}desktop`, label: w.pinDesktop, enabled: true, type: 'radio', checked: args.pinMode === 'desktop' },
      ],
    },
    { kind: 'item', id: `${PET_MENU_PIN_PREFIX}hidden`, label: w.hidePet, enabled: true },
    { kind: 'separator' },
    { kind: 'item', id: PET_MENU_ID.openSettings, label: w.openSettings, enabled: true },
  ];
  if (options.native) items.push({ kind: 'item', id: PET_MENU_ID.quit, label: w.quit, enabled: true });
  return items;
}

/** 页内菜单（浏览器退化）：菜单结构 + 弹出位置（窗口坐标）。 */
export interface PetBrowserMenu {
  items: PetMenuItem[];
  x: number;
  y: number;
}

type CursorListener = (sx: number, sy: number, wx: number, wy: number) => void;
type CommandListener = (cmd: string) => void;
type LayoutListener = () => void;
type BrowserMenuListener = (menu: PetBrowserMenu) => void;

/** 壳经 eval 调用的页面钩子（契约 §4「壳 → 页面」）。 */
export interface PetWindowHooks {
  onCursor(sx: number, sy: number, wx: number, wy: number): void;
  onCommand(cmd: string): void;
  onLayout(): void;
}

interface TauriInternals {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** 本模块用到的 window 子集（单测里用假对象）。 */
export interface PetShellHost {
  __TAURI_INTERNALS__?: TauriInternals | undefined;
  __cpmPet?: PetWindowHooks | undefined;
  location?: { origin: string };
  screen?: { availWidth?: number; availHeight?: number; availLeft?: number; availTop?: number; width?: number; height?: number };
  innerWidth?: number;
  innerHeight?: number;
  screenX?: number;
  screenY?: number;
  devicePixelRatio?: number;
  open?: (url?: string, target?: string, features?: string) => unknown;
  addEventListener?: (type: string, listener: (event: never) => void, options?: boolean | AddEventListenerOptions) => void;
  removeEventListener?: (type: string, listener: (event: never) => void, options?: boolean | EventListenerOptions) => void;
}

export interface PetShell {
  /** 运行在桌面壳里（有 __TAURI_INTERNALS__）。 */
  readonly native: boolean;
  setPassthrough(ignore: boolean): void;
  getLayout(): Promise<PetLayout>;
  moveTo(x: number, y: number): void;
  dragEnd(): Promise<{ x: number; y: number }>;
  setSize(width: number, height: number): Promise<void>;
  popupMenu(args: PetMenuArgs, words?: PetMenuWords): void;
  showMain(route?: string): void;
  hideMain(): void;
  quit(): void;
  /** 订阅（返回退订函数）。 */
  onCursor(listener: CursorListener): () => void;
  onCommand(listener: CommandListener): () => void;
  onLayout(listener: LayoutListener): () => void;
  /** 浏览器退化：页内菜单弹出请求。 */
  onBrowserMenu(listener: BrowserMenuListener): () => void;
  /** 浏览器退化：页内菜单点选（壳项用 window.open 兜底，其余按 onCommand 分发）。 */
  pickBrowserMenu(id: string): void;
  /** 卸下 window.__cpmPet 与浏览器监听（单测 / 热更新用）。 */
  dispose(): void;
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function subscribe<T>(set: Set<T>, listener: T): () => void {
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function emit<A extends unknown[]>(set: Set<(...args: A) => void>, ...args: A): void {
  for (const listener of [...set]) {
    try {
      listener(...args);
    } catch (error) {
      console.error('[pet] 订阅回调出错', error);
    }
  }
}

/** pet_get_layout 返回值校验（缺字段按 0 补，防壳版本不一致时整页崩）。 */
export function normalizeLayout(raw: unknown): PetLayout {
  const value = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const num = (key: string, fallback = 0): number => (finite(value[key]) ? (value[key] as number) : fallback);
  const workAreaX = num('workAreaX');
  const workAreaW = num('workAreaW');
  return {
    x: num('x'),
    y: num('y'),
    width: num('width'),
    height: num('height'),
    workAreaX,
    workAreaY: num('workAreaY'),
    workAreaW,
    workAreaH: num('workAreaH'),
    virtualMinX: num('virtualMinX', workAreaX),
    virtualMaxRight: num('virtualMaxRight', workAreaX + workAreaW),
    scale: num('scale', 1),
  };
}

export function createPetShell(host: PetShellHost): PetShell {
  const cursorListeners = new Set<CursorListener>();
  const commandListeners = new Set<CommandListener>();
  const layoutListeners = new Set<LayoutListener>();
  const menuListeners = new Set<BrowserMenuListener>();
  const warned = new Set<string>();
  let lastPointer = { x: 0, y: 0 };

  const internals = (): TauriInternals | undefined => {
    const candidate = host.__TAURI_INTERNALS__;
    return candidate !== undefined && typeof candidate.invoke === 'function' ? candidate : undefined;
  };
  const native = internals() !== undefined;

  const invoke = (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const bridge = internals();
    if (bridge === undefined) return Promise.reject(new Error('不在桌面壳里'));
    try {
      return Promise.resolve(bridge.invoke(cmd, args));
    } catch (error) {
      return Promise.reject(error);
    }
  };
  /** 不关心结果的命令：失败只记一次日志（拖动时 pet_move_to 高频，别刷屏）。 */
  const fire = (cmd: string, args: Record<string, unknown> = {}): void => {
    invoke(cmd, args).catch((error: unknown) => {
      if (warned.has(cmd)) return;
      warned.add(cmd);
      console.warn(`[pet] 壳命令 ${cmd} 失败`, error);
    });
  };

  const browserLayout = (): PetLayout => {
    const screen = host.screen ?? {};
    const width = host.innerWidth ?? 0;
    const height = host.innerHeight ?? 0;
    const workAreaX = screen.availLeft ?? 0;
    const workAreaY = screen.availTop ?? 0;
    const workAreaW = screen.availWidth ?? screen.width ?? width;
    const workAreaH = screen.availHeight ?? screen.height ?? height;
    return {
      x: host.screenX ?? 0,
      y: host.screenY ?? 0,
      width,
      height,
      workAreaX,
      workAreaY,
      workAreaW,
      workAreaH,
      virtualMinX: workAreaX,
      virtualMaxRight: workAreaX + workAreaW,
      scale: host.devicePixelRatio ?? 1,
    };
  };

  const getLayout = async (): Promise<PetLayout> => {
    if (!native) return browserLayout();
    try {
      return normalizeLayout(await invoke(PET_COMMAND.getLayout));
    } catch (error) {
      if (!warned.has(PET_COMMAND.getLayout)) {
        warned.add(PET_COMMAND.getLayout);
        console.warn('[pet] pet_get_layout 失败，按浏览器近似值处理', error);
      }
      return browserLayout();
    }
  };

  const openSameOrigin = (path: string): void => {
    const origin = host.location?.origin ?? '';
    try {
      host.open?.(`${origin}/${path.replace(/^\/+/, '')}`, '_blank');
    } catch (error) {
      console.warn('[pet] 打不开新标签', error);
    }
  };

  const hooks: PetWindowHooks = {
    onCursor(sx, sy, wx, wy) {
      if (!finite(sx) || !finite(sy) || !finite(wx) || !finite(wy)) return;
      emit(cursorListeners, sx, sy, wx, wy);
    },
    onCommand(cmd) {
      if (typeof cmd !== 'string' || cmd === '') return;
      emit(commandListeners, cmd);
    },
    onLayout() {
      emit(layoutListeners);
    },
  };
  host.__cpmPet = hooks;

  // 浏览器退化：页内 mousemove 当光标流（窗口坐标当屏幕坐标、窗口原点 0,0）；记下最近的指针位置给页内菜单定位
  const onMouseMove = (event: MouseEvent): void => {
    lastPointer = { x: event.clientX, y: event.clientY };
    hooks.onCursor(event.clientX, event.clientY, 0, 0);
  };
  const onPointer = (event: MouseEvent): void => {
    lastPointer = { x: event.clientX, y: event.clientY };
  };
  if (!native) {
    host.addEventListener?.('mousemove', onMouseMove as (event: never) => void, { passive: true });
    host.addEventListener?.('mousedown', onPointer as (event: never) => void, true);
    host.addEventListener?.('contextmenu', onPointer as (event: never) => void, true);
  }

  return {
    native,
    setPassthrough(ignore) {
      if (native) fire(PET_COMMAND.setPassthrough, { ignore });
    },
    getLayout,
    moveTo(x, y) {
      if (native && finite(x) && finite(y)) fire(PET_COMMAND.moveTo, { x: Math.round(x), y: Math.round(y) });
    },
    async dragEnd() {
      if (!native) {
        const layout = browserLayout();
        return { x: layout.x, y: layout.y };
      }
      try {
        const result = (await invoke(PET_COMMAND.dragEnd)) as { x?: unknown; y?: unknown } | null;
        if (result !== null && finite(result.x) && finite(result.y)) return { x: result.x, y: result.y };
      } catch (error) {
        console.warn('[pet] pet_drag_end 失败', error);
      }
      const layout = await getLayout();
      return { x: layout.x, y: layout.y };
    },
    async setSize(width, height) {
      if (!native || !finite(width) || !finite(height)) return;
      try {
        await invoke(PET_COMMAND.setSize, { width: Math.round(width), height: Math.round(height) });
      } catch (error) {
        console.warn('[pet] pet_set_size 失败', error);
      }
    },
    popupMenu(args, words) {
      if (native) {
        fire(PET_COMMAND.popupMenu, {
          active: args.active,
          muted: args.muted,
          speaking: args.speaking,
          mainVisible: args.mainVisible,
          pinMode: args.pinMode,
          scale: args.scale,
          role: args.role,
          roles: args.roles.map((role) => ({ id: role.id, name: role.name })),
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
        });
        return;
      }
      emit(menuListeners, { items: buildPetMenu(args, { native: false, words }), x: lastPointer.x, y: lastPointer.y });
    },
    showMain(route) {
      if (native) {
        fire(PET_COMMAND.showMain, route !== undefined && route !== '' ? { route } : {});
        return;
      }
      openSameOrigin(route ?? '');
    },
    hideMain() {
      if (native) fire(PET_COMMAND.hideMain);
    },
    quit() {
      if (native) fire(PET_COMMAND.quit);
    },
    onCursor: (listener) => subscribe(cursorListeners, listener),
    onCommand: (listener) => subscribe(commandListeners, listener),
    onLayout: (listener) => subscribe(layoutListeners, listener),
    onBrowserMenu: (listener) => subscribe(menuListeners, listener),
    pickBrowserMenu(id) {
      switch (id) {
        case PET_MENU_ID.toggleMain:
          openSameOrigin('');
          return;
        case PET_MENU_ID.openChat:
          openSameOrigin(PET_ROUTE_CHAT);
          return;
        case PET_MENU_ID.openSettings:
          openSameOrigin(PET_ROUTE_SETTINGS);
          return;
        case PET_MENU_ID.quit:
          return;
        default:
          hooks.onCommand(id);
      }
    },
    dispose() {
      if (host.__cpmPet === hooks) host.__cpmPet = undefined;
      if (!native) {
        host.removeEventListener?.('mousemove', onMouseMove as (event: never) => void);
        host.removeEventListener?.('mousedown', onPointer as (event: never) => void, true);
        host.removeEventListener?.('contextmenu', onPointer as (event: never) => void, true);
      }
      cursorListeners.clear();
      commandListeners.clear();
      layoutListeners.clear();
      menuListeners.clear();
    },
  };
}

let installed: PetShell | null = null;

/** 桌宠页的壳桥单例（main.tsx 渲染前装上，确保壳一 eval 就有 window.__cpmPet）。 */
export function getPetShell(): PetShell {
  if (installed === null) installed = createPetShell(window as unknown as PetShellHost);
  return installed;
}
