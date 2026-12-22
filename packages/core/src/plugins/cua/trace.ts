/**
 * 逐段计时（调延迟用）：环境变量 CUA_TRACE=1 时打 `[cua-trace] <标签> <墙钟毫秒> <附加>`，
 * 墙钟 = performance.timeOrigin + performance.now()，主线程与 ASR worker 可直接对齐。默认关闭、零开销。
 */
const enabled = process.env.CUA_TRACE === '1';

export function cuaTrace(label: string, extra = ''): void {
  if (!enabled) return;
  // eslint-disable-next-line no-console
  console.info(`[cua-trace] ${label} ${(performance.timeOrigin + performance.now()).toFixed(1)}${extra !== '' ? ` ${extra}` : ''}`);
}
