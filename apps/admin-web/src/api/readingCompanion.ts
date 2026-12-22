/**
 * 浏览器伴读（reading-companion）管理接口：连接状态与导出扩展。契约见 @cpmo/protocol reading-companion.ts 与 docs/reading-companion.md §6。
 *
 * - GET  /reading-companion/status            → ReadingCompanionStatus；core 插件没装上时 503 fail(msg='reading_companion.not_wired')；
 * - POST /reading-companion/extension/export  → ReadingCompanionExportResult；body {reveal?}（桌面模式下在访达 / 资源管理器里打开导出目录）；
 *   总开关关着 409 fail(msg='reading_companion.disabled')，写不出 500 fail(msg='reading_companion.export_failed')。
 *
 * 失败一律是机器码（ApiError.message = 服务端 msg），给人看的话在界面按 messages.readingCompanion.errors 渲染。
 * 协议包是 tsc 出的 CommonJS，前端只能拿类型：机器码清单在这里按类型穷举一份（漏一个、多一个都过不了类型检查）。
 */
import type { ReadingCompanionExportErrorCode, ReadingCompanionExportResult, ReadingCompanionStatus } from '@cpmo/protocol';
import { ApiError, apiGet, apiPost } from './http';

export const READING_COMPANION_STATUS_PATH = '/reading-companion/status';
export const READING_COMPANION_EXPORT_PATH = '/reading-companion/extension/export';

/** 导出目录名（镜像协议包 READING_COMPANION_EXPORT_DIR；写在下载目录下，重新导出写回同一目录）。 */
export const READING_COMPANION_EXPORT_DIR = 'cpmo-reading-companion';

const ERROR_CODE_SET: Readonly<Record<ReadingCompanionExportErrorCode, true>> = {
  'reading_companion.disabled': true,
  'reading_companion.export_failed': true,
  'reading_companion.not_wired': true,
};

/** 机器码去掉 `reading_companion.` 前缀（文案表 messages.readingCompanion.errors 的键）。 */
export type ReadingCompanionErrorKey = ReadingCompanionExportErrorCode extends `reading_companion.${infer K}` ? K : never;

const PREFIX = 'reading_companion.';

function isErrorCode(value: unknown): value is ReadingCompanionExportErrorCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODE_SET, value);
}

/** 失败里带的机器码键（ApiError.message 即服务端 msg）；不是机器码 → undefined（界面显示原文兜底）。 */
export function readingCompanionErrorKeyOf(failure: unknown): ReadingCompanionErrorKey | undefined {
  const code = isErrorCode(failure) ? failure : failure instanceof Error && isErrorCode(failure.message) ? failure.message : undefined;
  return code === undefined ? undefined : (code.slice(PREFIX.length) as ReadingCompanionErrorKey);
}

/** 服务端用不了伴读：core 插件没装上（503 not_wired）或旧版本 admin-server 没有这组路由（404）。 */
export function isReadingCompanionUnavailable(failure: unknown): boolean {
  if (readingCompanionErrorKeyOf(failure) === 'not_wired') return true;
  return failure instanceof ApiError && (failure.status === 404 || failure.status === 503);
}

export const fetchReadingCompanionStatus = (): Promise<ReadingCompanionStatus> => apiGet<ReadingCompanionStatus>(READING_COMPANION_STATUS_PATH);

/** 写出扩展（端口 / 令牌写进 config.js）；reveal = 桌面模式下顺手在文件管理器里打开导出目录。 */
export const exportReadingCompanionExtension = (options: { reveal?: boolean } = {}): Promise<ReadingCompanionExportResult> =>
  apiPost<ReadingCompanionExportResult>(READING_COMPANION_EXPORT_PATH, options.reveal === undefined ? {} : { reveal: options.reveal });
