/**
 * 字节数 → 人读的大小（`80.1 MB` / `512 KB` / `12 B`）：关于页更新卡（下载进度、安装包大小）与安装包善后提示共用。
 * 单独成文件是为了让首屏挂载的通知组件不把整个设置页 chunk 拖进来。
 * 规则：≥100 或单位是 B 取整，否则保留一位小数；非正数 / 非有限值统一 `0 B`（观测页 trace/traceModel 另有一套「—」口径，别混用）。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
