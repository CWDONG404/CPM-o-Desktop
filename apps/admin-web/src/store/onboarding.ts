/**
 * 安装后引导（onboarding）的完成状态：一把同步可预置的 localStorage 开关 + 一个响应式 store。
 *
 * - 键 `cpm-onboarding.done`：非空即视为已完成 / 已跳过（值为 ISO 时间或 '1'）。演示台 / 截图脚本可在首帧前直接写 '1' 预置跳过；
 *   URL 带 `?onboarding=skip` 同样写入（App 挂载时处理一次）。
 * - 首次启动是否自动进引导由 shouldAutoStartOnboarding 决定：没完成过 + 体检已到 + 必需项（语音模型 / 任务模型）缺失才跳，
 *   所以已经用配置文件配好的机器不会被拉进引导；设置弹窗里的「运行引导」不看这个开关，直达 /onboarding?restart=1。
 * - 向导的当前步只在 URL（`?step=<key>`，见 components/onboarding/steps.ts），不进这里：外观步整页重载后按 URL 回到原步，
 *   既不打完成标记、也不经过首启判定；这里只另存一份重载前后的滚动位置（sessionStorage，见文件末尾）。
 */
import { create } from 'zustand';

export const ONBOARDING_DONE_KEY = 'cpm-onboarding.done';
export const ONBOARDING_SKIP_QUERY = 'onboarding';

export function readOnboardingDone(): boolean {
  try {
    const value = window.localStorage.getItem(ONBOARDING_DONE_KEY);
    return value !== null && value !== '';
  } catch {
    return false;
  }
}

function writeOnboardingDone(value: string | null): void {
  try {
    if (value === null) window.localStorage.removeItem(ONBOARDING_DONE_KEY);
    else window.localStorage.setItem(ONBOARDING_DONE_KEY, value);
  } catch {
    // 写不进 localStorage（隐私模式）：本次会话内 store 仍生效
  }
}

interface OnboardingState {
  /** 已完成或已跳过。 */
  done: boolean;
  markDone(): void;
  reset(): void;
}

export const useOnboardingState = create<OnboardingState>()((set) => ({
  done: readOnboardingDone(),
  markDone: () => {
    writeOnboardingDone(new Date().toISOString());
    set({ done: true });
  },
  reset: () => {
    writeOnboardingDone(null);
    set({ done: false });
  },
}));

/** URL 预置：`?onboarding=skip` → 标记完成（演示 / 自动化拉起全新库时不被引导拦住）。返回是否处理了。 */
export function applyOnboardingUrlPreset(search: string = window.location.search): boolean {
  const params = new URLSearchParams(search);
  if (params.get(ONBOARDING_SKIP_QUERY) !== 'skip') return false;
  useOnboardingState.getState().markDone();
  return true;
}

export interface AutoStartInput {
  done: boolean;
  /** 体检结果已到（避免配置还没读到就误跳）。 */
  precheckLoaded: boolean;
  /** 必需项（语音模型 / 任务模型）有缺失。 */
  requiredMissing: boolean;
}

/** 首次启动自动进引导的判定（纯函数，有单测）。 */
export function shouldAutoStartOnboarding(input: AutoStartInput): boolean {
  return !input.done && input.precheckLoaded && input.requiredMissing;
}

// ─── 外观步整页重载前后的滚动位置 ─────────────────────────────────────────────
//
// 外观步点选风格 / 配色会整页重载（URL 的 ?step= 让重载后仍在这一步）；向导的滚动容器是 fixed 覆盖层，浏览器不会替它恢复滚动，
// 所以向导页在 pagehide 时把位置记进 sessionStorage，重载回来滚回原处（只认同一步、短时间内的记录；换步时丢掉）。只关滚动，与完成标记无关。

/** sessionStorage 键：{ step, top, at }。 */
export const ONBOARDING_SCROLL_KEY = 'cpm-onboarding.scroll';
/** 记录多久内有效：页面自己的 reload 与桌面壳「导航到当前地址」（切原生玻璃开关时）可能先后各载一次，两次都要滚回去。 */
export const ONBOARDING_SCROLL_TTL_MS = 15_000;

function sessionStore(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : (window.sessionStorage ?? null);
  } catch {
    return null;
  }
}

/** 记下某一步此刻的滚动位置（向导页 pagehide 时调用；位置 0 = 清掉；写不进就算了，只是回到顶部）。 */
export function rememberOnboardingScroll(step: string, top: number, now: number = Date.now()): void {
  if (!Number.isFinite(top) || top <= 0) {
    clearOnboardingScroll();
    return;
  }
  try {
    sessionStore()?.setItem(ONBOARDING_SCROLL_KEY, JSON.stringify({ step, top: Math.round(top), at: now }));
  } catch {
    // 隐私模式等写不进：重载后回到顶部
  }
}

/** 重载回来：同一步、未过期的记录 → 位置；其余 null（过期 / 别的步 / 脏值顺手清掉）。 */
export function readOnboardingScroll(step: string, now: number = Date.now()): number | null {
  const store = sessionStore();
  let raw: string | null = null;
  try {
    raw = store?.getItem(ONBOARDING_SCROLL_KEY) ?? null;
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const saved = JSON.parse(raw) as { step?: unknown; top?: unknown; at?: unknown } | null;
    const fresh = saved !== null && typeof saved.at === 'number' && now - saved.at >= 0 && now - saved.at < ONBOARDING_SCROLL_TTL_MS;
    if (fresh && saved.step === step && typeof saved.top === 'number' && saved.top > 0) return saved.top;
  } catch {
    // 脏值：当作没有
  }
  clearOnboardingScroll();
  return null;
}

/** 丢掉记录（换了步骤）。 */
export function clearOnboardingScroll(): void {
  try {
    sessionStore()?.removeItem(ONBOARDING_SCROLL_KEY);
  } catch {
    // 忽略
  }
}
