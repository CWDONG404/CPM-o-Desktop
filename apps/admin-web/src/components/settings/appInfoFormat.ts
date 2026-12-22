/**
 * 应用信息（GET /app/info）展示用的纯函数：关于与更新（AboutPanel）、开发者 › 构建信息（BuildInfoRows）、数据与隐私 › 数据位置（DataLocationRows）共用。
 * 10-16（评审 08-09）把构建信息与路径从关于页拆出去时一并抽到这里。
 */
import { intlTag, type Locale } from '../../i18n/locale';

/** 时间戳 → 当前语言习惯的「日期 时:分」（24 小时制）；空值「—」，非法值原样。 */
export function formatTime(value: string | null | undefined, locale: Locale): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(intlTag(locale), { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

/** 失败原因的一行文字。 */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 空串 → 「—」（提交号等可能为空的字段）。 */
export function orDash(value: string | null | undefined): string {
  return value === null || value === undefined || value === '' ? '—' : value;
}
