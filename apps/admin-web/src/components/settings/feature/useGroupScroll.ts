/**
 * 抽屉打开后把某个配置面组（NamespaceGroup 的 `.cpm-settings-group[data-namespace]`）滚到顶上并闪一下描边：
 * 组可能晚出现（注册表 / 配置面数据未到时是骨架），短周期重试，骨架不算命中；容器卸载即停。
 * 字段级定位由 CompactNamespaceRows 的 useFocusFlash 负责，这里只管「落到某组」（只给配置面 / 字段在二级弹窗里）。
 */
import { useEffect, type RefObject } from 'react';

const RETRY_MS = 80;
const RETRY_MAX = 25;
const FLASH_MS = 2400;
/** 与设置弹窗锚点定位同一个高亮类（settings-modal.css）。 */
const FLASH_CLASS = 'cpm-settings-flash';
const LOADING_CLASS = 'cpm-settings-group-loading';

/** 组容器的选择器（namespace 是 kebab-case 标识，转义引号兜底）。 */
export function groupSelector(namespace: string): string {
  return `.cpm-settings-group[data-namespace="${namespace.replace(/"/g, '\\"')}"]`;
}

export function useGroupScroll(rootRef: RefObject<HTMLElement>, namespace: string | undefined): void {
  useEffect(() => {
    if (namespace === undefined) return;
    let attempts = 0;
    let retryTimer: number | undefined;
    let clearTimer: number | undefined;
    let flashed: HTMLElement | undefined;
    const retry = (): void => {
      if (attempts++ < RETRY_MAX) retryTimer = window.setTimeout(attempt, RETRY_MS);
    };
    const attempt = (): void => {
      const root = rootRef.current;
      if (root !== null && !root.isConnected) return;
      const target = root?.querySelector<HTMLElement>(groupSelector(namespace));
      if (target === null || target === undefined || target.classList.contains(LOADING_CLASS)) {
        retry();
        return;
      }
      target.scrollIntoView({ block: 'start', behavior: 'smooth' });
      target.classList.add(FLASH_CLASS);
      flashed = target;
      clearTimer = window.setTimeout(() => target.classList.remove(FLASH_CLASS), FLASH_MS);
    };
    attempt();
    return () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(clearTimer);
      flashed?.classList.remove(FLASH_CLASS);
    };
  }, [namespace, rootRef]);
}
