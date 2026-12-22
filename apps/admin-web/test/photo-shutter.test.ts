/**
 * 拍照快门状态（store/photoShutter）：
 * - runPhotoCountdown：立刻显示 N，每秒减一，到 0 清掉数字并 resolve；0 秒直接 resolve、不显示；
 * - 中止（新请求打断 / 会话结束）：清掉数字并 reject，之后计时器不再改数字；已中止的 signal 一进来就 reject；
 * - flash：闪光计数 +1 且收掉倒计时数字。
 * 纯 Node：window 计时器转到全局（fake timers 接管）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPhotoCountdown, usePhotoShutter } from '../src/store/photoShutter';

beforeAll(() => {
  // 调用时才取全局计时器：fake timers 换掉的是全局函数
  vi.stubGlobal('window', {
    setInterval: (fn: () => void, ms: number) => setInterval(fn, ms),
    clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
});
afterAll(() => vi.unstubAllGlobals());

beforeEach(() => {
  vi.useFakeTimers();
  usePhotoShutter.setState({ countdown: null, flashNonce: 0 });
});
afterEach(() => {
  vi.useRealTimers();
});

const countdown = () => usePhotoShutter.getState().countdown;

describe('runPhotoCountdown', () => {
  it('立刻显示 N，每秒减一，到 0 清掉数字并 resolve', async () => {
    let done = false;
    const pending = runPhotoCountdown(3).then(() => {
      done = true;
    });
    expect(countdown()).toBe(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(countdown()).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(countdown()).toBe(1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(done).toBe(true);
    expect(countdown()).toBeNull();
  });

  it('0 秒：直接 resolve，不显示数字', async () => {
    await runPhotoCountdown(0);
    expect(countdown()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('中止：清掉数字并 reject，之后计时器不再改数字', async () => {
    const controller = new AbortController();
    const pending = runPhotoCountdown(5, controller.signal);
    const settled = pending.then(
      () => 'resolved',
      () => 'rejected',
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(countdown()).toBe(3);
    controller.abort();
    expect(await settled).toBe('rejected');
    expect(countdown()).toBeNull();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(countdown()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('已中止的 signal：一进来就 reject，不留计时器', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(runPhotoCountdown(3, controller.signal)).rejects.toThrow('aborted');
    expect(countdown()).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('flash', () => {
  it('闪光计数 +1，并收掉倒计时数字', () => {
    usePhotoShutter.getState().setCountdown(1);
    usePhotoShutter.getState().flash();
    expect(usePhotoShutter.getState()).toMatchObject({ countdown: null, flashNonce: 1 });
    usePhotoShutter.getState().flash();
    expect(usePhotoShutter.getState().flashNonce).toBe(2);
  });
});
