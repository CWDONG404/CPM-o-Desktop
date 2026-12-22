/**
 * 放大演示态的纯判定（与 store/videoSlot 同款：无副作用的小函数，单测直接喂参数）。
 *
 * 状态位本身在 store/uiLayout.videoPresenting（不落盘）；这里只回答两件事：
 * - canPresentVideo：现在有没有可演示的画面（没画面就别让人进去看一块黑）；
 * - shouldExitPresent：已经在演示态时，什么情况必须自动退出——画面源没了
 *   （关画面 / 屏幕共享被系统停掉 / 会话结束清流）或换了会话（演示跟着原会话走，不串台）。
 */
import type { VideoSource } from '@cpmo/protocol';

/** 会话身份：sessionId 优先，没建立号时退 startedAt；都没有 = 没有会话。 */
export type SessionKey = string | number | null;

/** 有本地画面源才谈得上放大演示（video 会话在发黑帧占槽时也不算）。 */
export function canPresentVideo(videoSource: VideoSource | null): boolean {
  return videoSource !== null;
}

export interface PresentGuard {
  /** 当前是否在演示态。 */
  presenting: boolean;
  /** 当前本地画面源。 */
  videoSource: VideoSource | null;
  /** 当前会话身份。 */
  sessionKey: SessionKey;
  /** 进入演示那一刻记下的会话身份。 */
  enteredFor: SessionKey;
}

/**
 * 是否必须退出演示态。不在演示态时恒为 false；否则：
 * - 画面源没了 → 退出（没东西可演示）；
 * - 换到另一个会话 → 退出（画面跟着进入时那个会话走，不串台）。
 *
 * 两处刻意不退出：进入时还没有会话（本地预览）之后才建立会话，不算换台；
 * 会话结束但画面还在（store 保留本地流）时继续演示，让用户自己退。
 */
export function shouldExitPresent({ presenting, videoSource, sessionKey, enteredFor }: PresentGuard): boolean {
  if (!presenting) return false;
  if (!canPresentVideo(videoSource)) return true;
  if (enteredFor === null || sessionKey === null) return false;
  return sessionKey !== enteredFor;
}

/** 当前会话身份（sessionId ?? startedAt ?? null）。 */
export function sessionKeyOf(session: { sessionId?: string; startedAt?: number } | null | undefined): SessionKey {
  return session?.sessionId ?? session?.startedAt ?? null;
}

/**
 * 入口按钮的说明文字：桌面客户端里按「整窗全屏」说，浏览器里按「铺满对话区 + 右栏」说——
 * 两条路行为不同，提示不能只写一种（tooltip 不进 SSR 标记，所以单独抽出来直接测）。
 */
export function presentEntryHint(native: boolean, words: { enterHint: string; enterHintFullscreen: string }): string {
  return native ? words.enterHintFullscreen : words.enterHint;
}

/**
 * 原生全屏对账：壳报回来的全屏状态该怎么落到界面上。
 * - `stale`=这条回答已经过期（又问过一次了）→ 返回 null，什么都别改。**壳的 IPC 回包不保证按发问顺序回来**：
 *   刚进演示时先问的那一次（那会儿还没全屏，答 false）可能比后面问的那次（答 true）更晚回来，
 *   按它办事就会把「刚进的全屏」判成「用户退出了全屏」，于是进去一下又被踢出来（真机实测：约 300ms 后掉出全屏，
 *   概率性复现）。只认最新一次询问的答案。
 * - `confirmed`=我们已经见过一次「真的进了全屏」（进全屏有动画，刚下完命令那几百毫秒里 is_fullscreen 还是 false，
 *   没确认过就不能把它当成「用户退出了全屏」）；
 * - 用户用绿灯 / ⌃⌘F / 菜单退出全屏 → 连演示态一起退（退出全屏就是退出这场演示，不留一个半截的窗口演示态）。
 *   这一条是产品口径（用户 2026-11-27 拍板），不是实现将就：别改成「落回页内演示层」。
 */
export function reconcileFullscreen({ presenting, confirmed, fullscreen, stale = false }: { presenting: boolean; confirmed: boolean; fullscreen: boolean; stale?: boolean }): {
  presentFullscreen: boolean;
  exitPresent: boolean;
} | null {
  if (stale) return null;
  if (!presenting) return { presentFullscreen: false, exitPresent: false };
  if (fullscreen) return { presentFullscreen: true, exitPresent: false };
  return { presentFullscreen: false, exitPresent: confirmed };
}
