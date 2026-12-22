/**
 * focusField 定位：挂载后把 root 里 `[data-key="<field>"]` 的那一行滚进视口并高亮 2.4s；目标可能晚出现（配置面数据未到），
 * 按 50ms × 30 重试（同 ConfigForm 的做法）。CompactNamespaceRows 与外观 / 桌宠的自绘行共用，口径一致。
 * 返回此刻应高亮的 key（调用方据此给行加 cpm-cfg-row-focus）。
 */
import { useEffect, useState, type RefObject } from 'react';
import { FOCUS_FLASH_MS, FOCUS_RETRY_MAX, FOCUS_RETRY_MS } from './compactModel';

/** 行的定位属性（SettingRow 的 data-key）。 */
export function rowSelector(field: string): string {
  return `[data-key="${field.replace(/"/g, '\\"')}"]`;
}

export function useFocusFlash(rootRef: RefObject<HTMLElement>, focusField: string | undefined, ready: boolean): string | null {
  const [flashKey, setFlashKey] = useState<string | null>(null);
  useEffect(() => {
    if (focusField === undefined) return;
    let attempts = 0;
    let retryTimer: number | undefined;
    let clearTimer: number | undefined;
    const tryFocus = (): void => {
      const target = rootRef.current?.querySelector<HTMLElement>(rowSelector(focusField));
      if (target === null || target === undefined) {
        if (attempts++ < FOCUS_RETRY_MAX) retryTimer = window.setTimeout(tryFocus, FOCUS_RETRY_MS);
        return;
      }
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setFlashKey(focusField);
      clearTimer = window.setTimeout(() => setFlashKey(null), FOCUS_FLASH_MS);
    };
    tryFocus();
    return () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusField, ready, rootRef]);
  return flashKey;
}
