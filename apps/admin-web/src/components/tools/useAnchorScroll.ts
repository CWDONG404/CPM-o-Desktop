/**
 * 能力页 · 锚点定位：深链（设置页「去能力页」、总览条的数字 / chip）带的区块或工具行锚点，
 * 在**切到目标 tab 且该 tab 的数据就绪之后**滚过去并短暂描边高亮。目标还没进 DOM（tab 刚挂上、行在加载）时短周期重试（最多约 3s）。
 *
 * 10-15 改版（tab 化，解析见 capabilities/capabilityTabs.ts）：锚点由页面按 ?tab / hash / 工具目录解析后传入，不再直接读 location.hash；
 * trigger 变了（每次导航的 location.key、切 tab）就重来一遍——同一个 chip 连点两次也会再定位一次。
 * MCP 工具行由 McpPanel 用 focusTool 自己展开 / 定位，页面不给这里传锚点。
 */
import { useEffect } from 'react';
import { ACCENT } from '../../theme/tokens';

const RETRY_MS = 100;
const RETRY_MAX = 30;
const FLASH_MS = 2400;

export interface AnchorScrollOptions {
  /** 要定位的元素 id；undefined / 空串 = 不定位。 */
  anchor: string | undefined;
  /** 目标 tab 的数据是否就绪（没就绪先不找，避免落到骨架上）。 */
  ready: boolean;
  /** 变化即重新定位（location.key + tab）。 */
  trigger: string;
}

export function useAnchorScroll({ anchor, ready, trigger }: AnchorScrollOptions): void {
  useEffect(() => {
    if (!ready || anchor === undefined || anchor === '') return;
    let attempts = 0;
    let retryTimer: number | undefined;
    let clearTimer: number | undefined;
    let restore: (() => void) | undefined;
    const tryScroll = (): void => {
      const target = document.getElementById(anchor);
      if (target === null) {
        if (attempts++ < RETRY_MAX) retryTimer = window.setTimeout(tryScroll, RETRY_MS);
        return;
      }
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const previousOutline = target.style.outline;
      const previousOffset = target.style.outlineOffset;
      target.style.outline = `2px solid ${ACCENT}`;
      target.style.outlineOffset = '2px';
      restore = () => {
        target.style.outline = previousOutline;
        target.style.outlineOffset = previousOffset;
      };
      clearTimer = window.setTimeout(() => {
        restore?.();
        restore = undefined;
      }, FLASH_MS);
    };
    tryScroll();
    return () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(clearTimer);
      restore?.();
    };
  }, [anchor, ready, trigger]);
}
