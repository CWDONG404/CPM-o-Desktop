/**
 * 拍照快门的界面状态（前台 take_photo）：倒计时数字 + 快门闪光（照搬原管理界面 store/photoShutter）。
 * 与 interactionSession 分开：那边每帧都在 set，快门只在拍照那几秒变化，单独一个小 store 让订阅它的覆盖层不跟着重渲染。
 */
import { create } from 'zustand';

export interface PhotoShutterState {
  /** 正在倒计时的剩余秒数（null = 没在倒计时）。 */
  countdown: number | null;
  /** 快门闪光计数：每拍成一张 +1（覆盖层据此放一次闪光动画）。 */
  flashNonce: number;
  setCountdown(countdown: number | null): void;
  flash(): void;
}

export const usePhotoShutter = create<PhotoShutterState>()((set) => ({
  countdown: null,
  flashNonce: 0,
  setCountdown: (countdown) => set({ countdown }),
  flash: () => set((state) => ({ flashNonce: state.flashNonce + 1, countdown: null })),
}));

/**
 * 倒计时：每秒更新一次 countdown，到 0 时 resolve；signal 中止时清掉数字并 reject。
 * 导出供 store 与单测共用（window 计时器，测试里用 fake timers）。
 */
export function runPhotoCountdown(seconds: number, signal?: AbortSignal): Promise<void> {
  const shutter = usePhotoShutter.getState();
  if (seconds <= 0) {
    shutter.setCountdown(null);
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let remaining = seconds;
    shutter.setCountdown(remaining);
    const timer = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(timer);
        signal?.removeEventListener('abort', onAbort);
        usePhotoShutter.getState().setCountdown(null);
        resolve();
        return;
      }
      usePhotoShutter.getState().setCountdown(remaining);
    }, 1_000);
    const onAbort = (): void => {
      window.clearInterval(timer);
      usePhotoShutter.getState().setCountdown(null);
      reject(new Error('aborted'));
    };
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}
