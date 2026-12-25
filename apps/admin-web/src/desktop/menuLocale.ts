/**
 * 界面语言 → 桌面壳原生菜单语言（issue #10-4）。
 *
 * 主窗口界面对 Tauri 是远端页面（见 windowShell.ts 的说明）：界面语言解析 / 切换都在前端，
 * 壳里的原生菜单（菜单栏 + 桌宠右键菜单）自己不知道。这里订阅 i18n 的 locale store，
 * 语言一变就把生效语言码 invoke 给壳的 `desktop_report_locale` 命令（zh* → 中文菜单，其余 → 英文）。
 *
 * 退化：浏览器里（没有 __TAURI_INTERNALS__）、老壳没这条命令 / 权限没放行 → 静默跳过，
 * 只影响菜单语言，不影响页面。jsdom 单测里没有 Tauri，同样自动 no-op。
 */
import { useLocaleStore, type Locale } from '../i18n/locale';

/** 壳命令名（desktop/src-tauri/src/main.rs；权限见 capabilities/remote.json）。 */
export const REPORT_LOCALE_COMMAND = 'desktop_report_locale';

/** 远端页面能拿到的 Tauri IPC（壳注入；与 windowShell.ts 同一形状）。 */
interface TauriInternals {
  invoke(cmd: string, args?: Record<string, unknown>): Promise<unknown>;
}

/** 本模块用到的 window 子集（单测里喂假对象）。 */
export interface MenuLocaleHost {
  __TAURI_INTERNALS__?: TauriInternals | undefined;
}

/** 上报一次生效语言（不在壳里 / 调用被拒都静默吞掉，返回是否送出去了）。 */
export function reportMenuLocale(locale: Locale, host: MenuLocaleHost = typeof window === 'undefined' ? {} : (window as unknown as MenuLocaleHost)): boolean {
  const bridge = host.__TAURI_INTERNALS__;
  if (bridge === undefined || typeof bridge.invoke !== 'function') return false;
  try {
    bridge.invoke(REPORT_LOCALE_COMMAND, { locale }).catch(() => {
      // 老壳没有这条命令 / 权限没放行：菜单留在系统语言缺省，页面语言不受影响
    });
  } catch {
    // invoke 同步抛（桥坏掉）也一样吞掉：只影响菜单语言，不该打断页面
  }
  return true;
}

let installed = false;

/**
 * 装上语言上报（main.tsx 启动时调一次）：立刻报当前语言，之后 locale 变化（设置里切换 /
 * 自定义语言包加载完成重算）都跟着报。重复调用 no-op；返回解绑函数（测试用）。
 */
export function installMenuLocaleReporter(host: MenuLocaleHost = typeof window === 'undefined' ? {} : (window as unknown as MenuLocaleHost)): () => void {
  if (installed) return () => undefined;
  installed = true;
  reportMenuLocale(useLocaleStore.getState().locale, host);
  return useLocaleStore.subscribe((state, previous) => {
    if (state.locale !== previous.locale) reportMenuLocale(state.locale, host);
  });
}
