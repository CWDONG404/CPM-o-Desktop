/**
 * 记忆页（pages/MemoryPage）的纯显示逻辑：
 * - compressionErrorText：前台会话记忆压缩失败码 → 一句人话（文案表来自 i18n memory.compressionErrors）。
 *   core foreground-memory 只落已知错误码（compression_timeout / compression_http_<状态码> / compression_invalid_* /
 *   compression_incomplete_response / 兜底 compression_failed），不落模型服务的错误正文；原码在界面「详情」里照样可看。
 * - l1TokenBudgetOf：L1 token 预算读配置 memory.l1TokenBudget（原先写死 400，改了配置页面不跟）。
 * 术语释义（L1 / L2 / FTS / 向量）在 i18n memory.terms。
 */
import type { Messages } from '../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../types/api';

export type CompressionErrorLabels = Messages['memory']['compressionErrors'];

const HTTP_CODE = /^compression_http_(\d{3})$/;
const FORMAT_CODES = new Set(['compression_invalid_summary', 'compression_invalid_events', 'compression_invalid_sources', 'compression_invalid_response']);

/** 压缩失败码 → 一句人话（不认识的码统称「压缩失败」，原码由界面「详情」给出）。 */
export function compressionErrorText(labels: CompressionErrorLabels, code: string): string {
  if (code === 'compression_timeout') return labels.timeout;
  const http = HTTP_CODE.exec(code);
  if (http !== null) {
    const status = Number(http[1]);
    if (status === 401 || status === 403) return labels.auth;
    if (status === 404) return labels.notFound;
    if (status === 429) return labels.rateLimited;
    if (status >= 500) return labels.serverError(status);
    return labels.httpError(status);
  }
  if (FORMAT_CODES.has(code)) return labels.invalidFormat;
  if (code === 'compression_incomplete_response') return labels.incomplete;
  return labels.unknown;
}

/** 配置 memory.l1TokenBudget 的当前值（配置没取到 / 不是正整数时回 undefined，界面如实说读不到，不拿默认值冒充）。 */
export function l1TokenBudgetOf(descriptor: Pick<ConfigNamespaceDescriptor, 'fields'> | undefined): number | undefined {
  const value = descriptor?.fields.find((field) => field.key === 'l1TokenBudget')?.value;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}
