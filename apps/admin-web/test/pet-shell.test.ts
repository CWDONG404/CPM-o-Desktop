/**
 * 桌宠壳桥（src/pet/shell.ts；契约 docs/desktop-pet.md §4 / §5）：
 * - 浏览器退化（没有 __TAURI_INTERNALS__）：各方法不抛；穿透 / 移动 / 收尾 / 改尺寸 no-op；布局按 window.screen 近似；
 *   右键菜单弹页内菜单（同一组 id、不含退出、定位到最近一次按下的位置）；显示主面板 / 对话页 / 桌宠设置用 window.open 同源地址；
 *   页内 mousemove 当光标流（窗口坐标当屏幕坐标）；
 * - window.__cpmPet 的 onCursor / onCommand / onLayout 订阅分发（多订阅、退订、坏参数丢弃、一个回调抛错不影响别的）；
 * - 有 internals 时 invoke 的命令名与参数形状逐字对契约（九个命令；坐标 / 尺寸取整；无参命令传 {}）；失败不抛。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  PET_COMMAND,
  PET_MENU_SCALES,
  SHELL_HANDLED_MENU_IDS,
  buildPetMenu,
  createPetShell,
  normalizeLayout,
  type PetBrowserMenu,
  type PetMenuArgs,
  type PetMenuItem,
  type PetShellHost,
} from '../src/pet/shell';

type Listener = (event: never) => void;

/** 假 window：记录 addEventListener，open 记调用。 */
function fakeHost(extra: Partial<PetShellHost> = {}): PetShellHost & { listeners: Map<string, Listener[]>; opened: unknown[][] } {
  const listeners = new Map<string, Listener[]>();
  const opened: unknown[][] = [];
  return {
    location: { origin: 'http://127.0.0.1:46300' },
    screen: { availLeft: 0, availTop: 25, availWidth: 1512, availHeight: 920 },
    innerWidth: 588,
    innerHeight: 860,
    screenX: 900,
    screenY: 80,
    devicePixelRatio: 2,
    open: (...args: unknown[]) => {
      opened.push(args);
      return null;
    },
    addEventListener: (type: string, listener: Listener) => {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener));
    },
    listeners,
    opened,
    ...extra,
  };
}

const ARGS: PetMenuArgs = {
  active: true,
  muted: false,
  speaking: true,
  mainVisible: true,
  pinMode: 'always_on_top',
  scale: 140,
  role: 'haru',
  roles: [
    { id: 'hijiki', name: '黑猫 Hijiki' },
    { id: 'haru', name: 'Haru' },
  ],
};

/** 菜单里所有可点项的 id（拍平子菜单）。 */
function menuIds(items: PetMenuItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'item' ? [item.id] : item.kind === 'submenu' ? menuIds(item.items) : []));
}

function findItem(items: PetMenuItem[], id: string): Extract<PetMenuItem, { kind: 'item' }> | undefined {
  for (const item of items) {
    if (item.kind === 'item' && item.id === id) return item;
    if (item.kind === 'submenu') {
      const found = findItem(item.items, id);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

describe('契约常量', () => {
  it('九个壳命令名逐字一致', () => {
    expect(Object.values(PET_COMMAND).sort()).toEqual(
      ['pet_set_passthrough', 'pet_get_layout', 'pet_move_to', 'pet_drag_end', 'pet_set_size', 'pet_popup_menu', 'pet_show_main', 'pet_hide_main', 'pet_quit'].sort(),
    );
  });

  it('壳处理的菜单项', () => {
    expect([...SHELL_HANDLED_MENU_IDS].sort()).toEqual(['open-chat', 'open-settings', 'quit', 'toggle-main']);
  });

  it('菜单 id 与契约 §5 一致（原生：含退出）', () => {
    const items = buildPetMenu(ARGS, { native: true });
    expect(menuIds(items)).toEqual([
      'toggle-conversation',
      'interrupt',
      'toggle-mute',
      'toggle-main',
      'open-chat',
      'role:hijiki',
      'role:haru',
      'scale:70',
      'scale:100',
      'scale:140',
      'scale:200',
      'pin:always_on_top',
      'pin:desktop',
      'pin:hidden',
      'open-settings',
      'quit',
    ]);
    expect(PET_MENU_SCALES.map((scale) => `${scale.label}${scale.value}`)).toEqual(['小70', '中100', '大140', '特大200']);
  });

  it('菜单文案 / 勾选 / 可用状态随参数变', () => {
    const items = buildPetMenu(ARGS, { native: true });
    expect(findItem(items, 'toggle-conversation')?.label).toBe('结束对话');
    expect(findItem(items, 'interrupt')?.enabled).toBe(true);
    expect(findItem(items, 'toggle-mute')).toMatchObject({ label: '静音麦克风', enabled: true, checked: false, type: 'checkbox' });
    expect(findItem(items, 'toggle-main')?.label).toBe('隐藏主面板');
    expect(findItem(items, 'role:haru')).toMatchObject({ checked: true, type: 'radio' });
    expect(findItem(items, 'role:hijiki')?.checked).toBe(false);
    expect(findItem(items, 'scale:140')?.checked).toBe(true);
    expect(findItem(items, 'pin:always_on_top')?.checked).toBe(true);
    expect(findItem(items, 'pin:hidden')?.label).toBe('隐藏桌宠');
    expect(findItem(items, 'open-settings')?.label).toBe('桌宠设置…');
    expect(findItem(items, 'quit')?.label).toBe('退出 CPM-o Desktop');

    const idle = buildPetMenu({ ...ARGS, active: false, speaking: false, muted: true, mainVisible: false, pinMode: 'desktop' }, { native: true });
    expect(findItem(idle, 'toggle-conversation')?.label).toBe('开始对话');
    expect(findItem(idle, 'interrupt')?.enabled).toBe(false);
    expect(findItem(idle, 'toggle-mute')).toMatchObject({ label: '取消静音', enabled: false, checked: true });
    expect(findItem(idle, 'toggle-main')?.label).toBe('显示主面板');
    expect(findItem(idle, 'pin:desktop')?.checked).toBe(true);
  });

  it('浏览器页内菜单：不含退出，「显示主面板」恒定', () => {
    const items = buildPetMenu(ARGS, { native: false });
    expect(menuIds(items)).not.toContain('quit');
    expect(findItem(items, 'toggle-main')?.label).toBe('显示主面板');
  });
});

describe('浏览器退化（没有 __TAURI_INTERNALS__）', () => {
  it('不是桌面壳；各方法不抛，no-op 的不打开任何东西', async () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    expect(shell.native).toBe(false);
    expect(() => {
      shell.setPassthrough(true);
      shell.moveTo(10, 20);
      shell.hideMain();
      shell.quit();
    }).not.toThrow();
    await expect(shell.setSize(588, 860)).resolves.toBeUndefined();
    await expect(shell.dragEnd()).resolves.toEqual({ x: 900, y: 80 });
    expect(host.opened).toEqual([]);
  });

  it('pet_get_layout 按 window.screen 近似', async () => {
    const shell = createPetShell(fakeHost());
    await expect(shell.getLayout()).resolves.toEqual({
      x: 900,
      y: 80,
      width: 588,
      height: 860,
      workAreaX: 0,
      workAreaY: 25,
      workAreaW: 1512,
      workAreaH: 920,
      virtualMinX: 0,
      virtualMaxRight: 1512,
      scale: 2,
    });
  });

  it('连 window.screen 都没有也不抛', async () => {
    const shell = createPetShell({});
    await expect(shell.getLayout()).resolves.toMatchObject({ x: 0, y: 0, width: 0, height: 0, scale: 1 });
    expect(() => shell.showMain('chat')).not.toThrow();
    expect(() => shell.popupMenu(ARGS)).not.toThrow();
  });

  it('右键菜单 → 页内菜单（定位到最近一次按下的位置）', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    const menus: PetBrowserMenu[] = [];
    shell.onBrowserMenu((menu) => menus.push(menu));
    for (const listener of host.listeners.get('contextmenu') ?? []) (listener as (event: { clientX: number; clientY: number }) => void)({ clientX: 120, clientY: 340 });
    shell.popupMenu(ARGS);
    expect(menus).toHaveLength(1);
    expect(menus[0]).toMatchObject({ x: 120, y: 340 });
    expect(menuIds(menus[0]!.items)).not.toContain('quit');
  });

  it('显示主面板 / 页内菜单的壳项 → window.open 同源地址；退出不做事；其余按 onCommand 分发', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    const commands: string[] = [];
    shell.onCommand((cmd) => commands.push(cmd));
    shell.showMain('chat');
    shell.pickBrowserMenu('toggle-main');
    shell.pickBrowserMenu('open-chat');
    shell.pickBrowserMenu('open-settings');
    shell.pickBrowserMenu('quit');
    shell.pickBrowserMenu('role:haru');
    shell.pickBrowserMenu('toggle-conversation');
    expect(host.opened).toEqual([
      ['http://127.0.0.1:46300/chat', '_blank'],
      ['http://127.0.0.1:46300/', '_blank'],
      ['http://127.0.0.1:46300/chat', '_blank'],
      ['http://127.0.0.1:46300/settings?g=pet', '_blank'],
    ]);
    expect(commands).toEqual(['role:haru', 'toggle-conversation']);
  });

  it('页内 mousemove 当光标流（窗口坐标当屏幕坐标，窗口原点 0,0）', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    const cursor: number[][] = [];
    shell.onCursor((...args) => cursor.push(args));
    for (const listener of host.listeners.get('mousemove') ?? []) (listener as (event: { clientX: number; clientY: number }) => void)({ clientX: 33, clientY: 44 });
    expect(cursor).toEqual([[33, 44, 0, 0]]);
  });
});

describe('window.__cpmPet：壳 → 页面的订阅分发', () => {
  it('挂上三个方法；onCommand 多订阅 / 退订 / 坏参数丢弃 / 回调抛错不影响别的', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    const hooks = host.__cpmPet;
    expect(typeof hooks?.onCursor).toBe('function');
    expect(typeof hooks?.onCommand).toBe('function');
    expect(typeof hooks?.onLayout).toBe('function');

    const first: string[] = [];
    const second: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    shell.onCommand(() => {
      throw new Error('坏回调');
    });
    const off = shell.onCommand((cmd) => first.push(cmd));
    shell.onCommand((cmd) => second.push(cmd));
    hooks?.onCommand('toggle-mute');
    off();
    hooks?.onCommand('pin:hidden');
    hooks?.onCommand('' as string);
    (hooks?.onCommand as unknown as (value: unknown) => void)(42);
    expect(first).toEqual(['toggle-mute']);
    expect(second).toEqual(['toggle-mute', 'pin:hidden']);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('onCursor 丢弃非数值参数；onLayout 透传', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    const cursor: number[][] = [];
    let layouts = 0;
    shell.onCursor((...args) => cursor.push(args));
    shell.onLayout(() => {
      layouts += 1;
    });
    host.__cpmPet?.onCursor(100, 200, 50, 60);
    host.__cpmPet?.onCursor(Number.NaN, 200, 50, 60);
    (host.__cpmPet?.onCursor as unknown as (...values: unknown[]) => void)('1', 2, 3, 4);
    host.__cpmPet?.onLayout();
    expect(cursor).toEqual([[100, 200, 50, 60]]);
    expect(layouts).toBe(1);
  });

  it('dispose 卸下 window.__cpmPet 与浏览器监听', () => {
    const host = fakeHost();
    const shell = createPetShell(host);
    shell.dispose();
    expect(host.__cpmPet).toBeUndefined();
    expect(host.listeners.get('mousemove')).toEqual([]);
  });
});

describe('桌面壳（有 __TAURI_INTERNALS__）：invoke 命令名与参数形状', () => {
  function nativeShell(result: (cmd: string) => unknown = () => null) {
    const calls: Array<[string, unknown]> = [];
    const host = fakeHost({
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async (cmd: string, args?: Record<string, unknown>) => {
          calls.push([cmd, args]);
          return result(cmd);
        }),
      },
    });
    return { shell: createPetShell(host), calls, host };
  }

  it('九个命令逐字对契约 §4', async () => {
    const layout = { x: 1, y: 2, width: 588, height: 860, workAreaX: 0, workAreaY: 25, workAreaW: 1512, workAreaH: 920, virtualMinX: -1920, virtualMaxRight: 1512, scale: 2 };
    const { shell, calls, host } = nativeShell((cmd) => (cmd === 'pet_get_layout' ? layout : cmd === 'pet_drag_end' ? { x: 30, y: 40 } : null));
    expect(shell.native).toBe(true);
    shell.setPassthrough(true);
    shell.setPassthrough(false);
    await expect(shell.getLayout()).resolves.toEqual(layout);
    shell.moveTo(10.4, 20.6);
    await expect(shell.dragEnd()).resolves.toEqual({ x: 30, y: 40 });
    await shell.setSize(587.6, 860);
    shell.popupMenu(ARGS);
    shell.showMain('settings?g=pet');
    shell.showMain();
    shell.hideMain();
    shell.quit();
    await Promise.resolve();
    expect(calls).toEqual([
      ['pet_set_passthrough', { ignore: true }],
      ['pet_set_passthrough', { ignore: false }],
      ['pet_get_layout', {}],
      ['pet_move_to', { x: 10, y: 21 }],
      ['pet_drag_end', {}],
      ['pet_set_size', { width: 588, height: 860 }],
      [
        'pet_popup_menu',
        {
          active: true,
          muted: false,
          speaking: true,
          mainVisible: true,
          pinMode: 'always_on_top',
          scale: 140,
          role: 'haru',
          roles: [
            { id: 'hijiki', name: '黑猫 Hijiki' },
            { id: 'haru', name: 'Haru' },
          ],
        },
      ],
      ['pet_show_main', { route: 'settings?g=pet' }],
      ['pet_show_main', {}],
      ['pet_hide_main', {}],
      ['pet_quit', {}],
    ]);
    // 桌面里不装浏览器退化监听、不 window.open
    expect(host.listeners.get('mousemove')).toBeUndefined();
    expect(host.opened).toEqual([]);
  });

  it('壳菜单命令经 window.__cpmPet.onCommand 到订阅者', () => {
    const { shell, host } = nativeShell();
    const commands: string[] = [];
    shell.onCommand((cmd) => commands.push(cmd));
    host.__cpmPet?.onCommand('scale:200');
    expect(commands).toEqual(['scale:200']);
  });

  it('命令失败不抛（fire-and-forget 只记一次日志）；布局取不到按近似值', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const host = fakeHost({
      __TAURI_INTERNALS__: {
        invoke: vi.fn(async () => {
          throw new Error('command pet_move_to not allowed');
        }),
      },
    });
    const shell = createPetShell(host);
    expect(() => {
      shell.moveTo(1, 2);
      shell.moveTo(3, 4);
    }).not.toThrow();
    await expect(shell.getLayout()).resolves.toMatchObject({ width: 588, height: 860 });
    await expect(shell.setSize(1, 2)).resolves.toBeUndefined();
    await expect(shell.dragEnd()).resolves.toEqual({ x: 900, y: 80 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('pet_move_to'))).toHaveLength(1);
    warn.mockRestore();
  });

  it('normalizeLayout：缺字段按 0 补，virtual* 缺省取工作区', () => {
    expect(normalizeLayout({ x: 5, workAreaX: 10, workAreaW: 100 })).toEqual({
      x: 5,
      y: 0,
      width: 0,
      height: 0,
      workAreaX: 10,
      workAreaY: 0,
      workAreaW: 100,
      workAreaH: 0,
      virtualMinX: 10,
      virtualMaxRight: 110,
      scale: 1,
    });
    expect(normalizeLayout(null).scale).toBe(1);
  });
});
