/**
 * 主窗口壳桥（只有「整窗全屏」这一件事）。
 *
 * 界面在桌面客户端里是 `http://127.0.0.1:<端口>`，对 Tauri 是**远端页面**：能用的窗口命令由
 * `desktop/src-tauri/capabilities/remote.json` 逐条放行（`withGlobalTauri:false`，所以没有 `window.__TAURI__`
 * 这一套 JS API，只有壳一定会注入的 `window.__TAURI_INTERNALS__.invoke`——与桌宠页同一条路，见 src/pet/shell.ts）。
 * 核心窗口命令不带 label 时作用在**发起调用的那个窗口**上（tauri 的 window 插件 get_window：label 为空就是自己）。
 *
 * 退化：浏览器里（或壳没放行这两条权限的老版本）`native` 为 false / 调用被拒，调用方自己回落到页内演示层，
 * 不抛错、不打断。
 */

/** 远端页面能拿到的 Tauri IPC（壳注入；浏览器里没有）。 */
export interface TauriInternals {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** 本模块用到的 window 子集（单测里喂假对象）。 */
export interface WindowShellHost {
  __TAURI_INTERNALS__?: TauriInternals | undefined;
}

/** 窗口命令名（tauri 的 window 核心插件；权限见 remote.json）。 */
export const WINDOW_COMMAND = {
  setFullscreen: 'plugin:window|set_fullscreen',
  isFullscreen: 'plugin:window|is_fullscreen',
} as const;

export interface WindowShell {
  /** 运行在桌面壳里（有 __TAURI_INTERNALS__）。 */
  readonly native: boolean;
  /** 整窗进出原生全屏（macOS 独占一个 Space；Windows / Linux 是普通全屏窗口——tauri set_fullscreen 三平台都有）。失败按 false 返回，不抛。 */
  setFullscreen(on: boolean): Promise<boolean>;
  /** 当前是不是原生全屏；问不到（不在壳里 / 被 ACL 拒）返回 null，调用方据此降级。 */
  isFullscreen(): Promise<boolean | null>;
}

export function createWindowShell(host: WindowShellHost): WindowShell {
  const internals = (): TauriInternals | undefined => {
    const candidate = host.__TAURI_INTERNALS__;
    return candidate !== undefined && typeof candidate.invoke === 'function' ? candidate : undefined;
  };
  const warned = new Set<string>();
  const invoke = async (cmd: string, args: Record<string, unknown> = {}): Promise<unknown> => {
    const bridge = internals();
    if (bridge === undefined) throw new Error('不在桌面壳里');
    return bridge.invoke(cmd, args);
  };
  /** 同一条命令只记一次日志（壳没放行时别刷屏）。 */
  const note = (cmd: string, error: unknown): void => {
    if (warned.has(cmd)) return;
    warned.add(cmd);
    console.warn(`[desktop] 窗口命令 ${cmd} 不可用，放大演示改用页内演示层`, error);
  };

  return {
    get native() {
      return internals() !== undefined;
    },
    async setFullscreen(on: boolean): Promise<boolean> {
      try {
        // label 省略 = 作用在发起调用的窗口（main）
        await invoke(WINDOW_COMMAND.setFullscreen, { value: on });
        return true;
      } catch (error) {
        note(WINDOW_COMMAND.setFullscreen, error);
        return false;
      }
    },
    async isFullscreen(): Promise<boolean | null> {
      try {
        return (await invoke(WINDOW_COMMAND.isFullscreen, {})) === true;
      } catch (error) {
        note(WINDOW_COMMAND.isFullscreen, error);
        return null;
      }
    },
  };
}

/** 进程内单例：模块载入时不碰 window（SSR 单测里也能 import）。 */
let cached: WindowShell | null = null;
export function windowShell(): WindowShell {
  if (cached === null) cached = createWindowShell(typeof window === 'undefined' ? {} : (window as unknown as WindowShellHost));
  return cached;
}
