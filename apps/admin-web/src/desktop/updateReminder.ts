/**
 * 新版本提示的「别再烦我」状态（纯逻辑，不碰 React / antd，UpdateNotice.tsx 用它）。
 *
 * 两档，语义不同：
 * - **跳过此版本**：按版本号永久记住，只记一个；发了更新的版本照常提示。
 * - **稍后**：把**这一个版本**压 SNOOZE_MS（24 小时）。落 localStorage，所以整页重载、
 *   切到 Coding 前台再回来都还压着——0.2.61 以前「稍后」只关掉通知、不落任何状态，
 *   叠加 6 小时轮询 + 回前台 30 分钟复检 + 每次整页重载后的 8 秒首检，同一个版本会反复弹。
 *
 * localStorage 写不进（隐私模式等）时退到进程内变量：本次运行里不再骚扰，重载后最多再弹一次。
 */

/** 「跳过此版本」记住的版本号（只记一个）。 */
export const SKIPPED_UPDATE_STORAGE_KEY = 'cpm-harness.update.skippedVersion';
/** 「稍后」记住的静默期：{"version":"0.2.62","until":1766000000000}。 */
export const SNOOZED_UPDATE_STORAGE_KEY = 'cpm-harness.update.snoozedUntil';
/** 「稍后」压住同一个版本的时长。 */
export const SNOOZE_MS = 24 * 60 * 60_000;

export type UpdateSnooze = { version: string; until: number };

let memorySnooze: UpdateSnooze | null = null;

/** 仅供测试：清掉进程内兜底。 */
export function resetSnoozeMemory(): void {
  memorySnooze = null;
}

export function readSkippedVersion(): string | null {
  try {
    return window.localStorage.getItem(SKIPPED_UPDATE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function skipVersion(version: string): void {
  try {
    window.localStorage.setItem(SKIPPED_UPDATE_STORAGE_KEY, version);
  } catch {
    // 隐私模式等写不进：只影响「跳过」记忆
  }
}

function parseSnooze(raw: string | null): UpdateSnooze | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return null;
    const { version, until } = value as { version?: unknown; until?: unknown };
    if (typeof version !== 'string' || version === '') return null;
    if (typeof until !== 'number' || !Number.isFinite(until)) return null;
    return { version, until };
  } catch {
    return null; // 坏数据当作没压过
  }
}

/** 当前还生效的静默期；过期、坏数据、读不出来都回 null。 */
export function readSnooze(now: number = Date.now()): UpdateSnooze | null {
  let stored: UpdateSnooze | null = null;
  try {
    stored = parseSnooze(window.localStorage.getItem(SNOOZED_UPDATE_STORAGE_KEY));
  } catch {
    stored = null;
  }
  const snooze = stored ?? memorySnooze;
  if (snooze === null) return null;
  return snooze.until > now ? snooze : null;
}

/** 点「稍后」或关掉通知：把这一个版本压 SNOOZE_MS。 */
export function snoozeVersion(version: string, now: number = Date.now()): void {
  const snooze: UpdateSnooze = { version, until: now + SNOOZE_MS };
  memorySnooze = snooze;
  try {
    window.localStorage.setItem(SNOOZED_UPDATE_STORAGE_KEY, JSON.stringify(snooze));
  } catch {
    // 写不进就只靠 memorySnooze
  }
}

/** 这个版本此刻是否被「稍后」压着（只压同一个版本号）。 */
export function isSnoozed(version: string, now: number = Date.now()): boolean {
  const snooze = readSnooze(now);
  return snooze !== null && snooze.version === version;
}

/**
 * 这次检查结果该不该弹通知。放在这里而不是 UpdateNotice 的 effect 里，是为了能被测试钉住——
 * effect 在本仓的静态渲染测试里根本不执行。
 */
export function shouldNotify(
  result: { hasUpdate: boolean; latest: { version: string } | null },
  now: number = Date.now(),
): boolean {
  if (!result.hasUpdate || result.latest === null) return false;
  if (readSkippedVersion() === result.latest.version) return false;
  if (isSnoozed(result.latest.version, now)) return false;
  return true;
}
