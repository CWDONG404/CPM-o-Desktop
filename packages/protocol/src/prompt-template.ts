import type { PromptLanguageBase } from './prompt-language';

/** 前台/后台共享的会话运行时上下文。 */
export interface SessionRuntimeContext {
  sessionId: string;
  timezone: string;
  locale: string;
  utcOffsetMinutes: number;
  sessionStartedAt: string;
  currentTimeIso: string;
  enabledTools: string[];
  /** 发起会话的界面（session.start.surface；不进提示词，只供执行器分流）。 */
  surface?: 'coding' | 'cua';
  /** 这一代连接的媒体模式（video = O5 每个单元收一帧画面；不进模板变量，只供 coding 前台加「你能看到画面」一段）。 */
  mediaMode?: 'audio' | 'video';
}

export const PROMPT_TEMPLATE_VARIABLES = [
  { name: 'session_id', description: '当前会话 ID' },
  { name: 'timezone', description: '浏览器 IANA 时区，如 Asia/Shanghai' },
  { name: 'locale', description: '浏览器语言区域，如 zh-CN' },
  { name: 'utc_offset', description: 'UTC 偏移，如 +08:00' },
  { name: 'session_started_at', description: '会话开始时间（ISO 8601）' },
  { name: 'current_time_iso', description: '渲染提示词时的当前时间（ISO 8601）' },
  { name: 'enabled_tools', description: '本会话实际启用的前台工具名，逗号分隔' },
] as const;

export type PromptTemplateVariable = (typeof PROMPT_TEMPLATE_VARIABLES)[number]['name'];

export function formatUtcOffset(minutes: number): string {
  const sign = minutes >= 0 ? '+' : '-';
  const absolute = Math.abs(minutes);
  return `${sign}${String(Math.floor(absolute / 60)).padStart(2, '0')}:${String(absolute % 60).padStart(2, '0')}`;
}

export function promptTemplateValues(context: SessionRuntimeContext): Record<PromptTemplateVariable, string> {
  return {
    session_id: context.sessionId,
    timezone: context.timezone,
    locale: context.locale,
    utc_offset: formatUtcOffset(context.utcOffsetMinutes),
    session_started_at: context.sessionStartedAt,
    current_time_iso: context.currentTimeIso,
    enabled_tools: context.enabledTools.join(', '),
  };
}

/** 未知变量原样保留，便于配置页发现拼写错误而不是静默吞掉。 */
export function renderPromptTemplate(template: string, context: SessionRuntimeContext): string {
  const values = promptTemplateValues(context);
  return template.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (token, name: string) => {
    return Object.prototype.hasOwnProperty.call(values, name)
      ? values[name as PromptTemplateVariable]
      : token;
  });
}

/** 运行时上下文块标题（按固定段语种；后台任务模型一律中文）。 */
export const RUNTIME_CONTEXT_TITLES: Readonly<Record<PromptLanguageBase, string>> = {
  'zh-CN': '[会话运行时上下文]',
  en: '[Session runtime context]',
};

/**
 * 会话运行时上下文块（挂任务正文尾部）。没有会话的任务（对外 API 单发）sessionId 为空，不出 session_id 行。
 * base：标题用哪种语种（前台按会话的提示词语种；缺省中文）。key=value 行不翻译。
 */
export function runtimeContextPrompt(context: SessionRuntimeContext, base: PromptLanguageBase = 'zh-CN'): string {
  return [
    RUNTIME_CONTEXT_TITLES[base],
    ...(context.sessionId !== '' ? [`session_id=${context.sessionId}`] : []),
    `timezone=${context.timezone}`,
    `locale=${context.locale}`,
    `utc_offset=${formatUtcOffset(context.utcOffsetMinutes)}`,
    `session_started_at=${context.sessionStartedAt}`,
    `current_time_iso=${context.currentTimeIso}`,
  ].join('\n');
}
