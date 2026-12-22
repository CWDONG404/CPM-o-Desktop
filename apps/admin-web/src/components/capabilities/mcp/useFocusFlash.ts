/**
 * 深链定位：目标（工具行 / server 卡片）进 DOM 后滚到视口中间并短暂高亮；同一个目标只定位一次
 * （用户把卡片折起再展开不会被再次拽回去，换了目标才重新定位）。
 * 目标所在的卡片刚展开、还没渲染出来时短周期重试（最多约 3s），与 components/tools/useAnchorScroll 同一口径。
 * 高亮由调用方按返回的 flashId 用 box-shadow 画（React 管理），不直接改 DOM 的 outline——
 * 页面主体的 useAnchorScroll 若同时描边同一行，两者互不覆盖、也不会把对方的描边「恢复」成残留。
 */
import { useEffect, useRef, useState } from 'react';

const RETRY_MS = 100;
const RETRY_MAX = 30;
export const FLASH_MS = 2400;

export function useFocusFlash(targetId: string | undefined, ready: boolean): string | undefined {
  const [flashId, setFlashId] = useState<string | undefined>(undefined);
  const located = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!ready || targetId === undefined || located.current === targetId) return;
    let attempts = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const tryScroll = (): void => {
      const target = document.getElementById(targetId);
      if (target === null) {
        if (attempts++ < RETRY_MAX) retryTimer = setTimeout(tryScroll, RETRY_MS);
        return;
      }
      located.current = targetId;
      target.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
      setFlashId(targetId);
    };
    tryScroll();
    return () => clearTimeout(retryTimer);
  }, [targetId, ready]);
  useEffect(() => {
    if (flashId === undefined) return;
    const timer = setTimeout(() => setFlashId(undefined), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flashId]);
  return flashId;
}
