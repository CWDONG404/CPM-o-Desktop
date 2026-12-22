/**
 * 「把整场会话推到外部库」这个可选扩展点的契约与注册表。
 *
 * 本地导出（下载 zip）是产品自带能力，不走这里；这里只管**往某个外部服务推**：本发行带了一个这样的目标，
 * 公开发行没有。没有目标时回放页「⋯」里不出推送项、设置 › 数据与隐私 里少一组、开发者会话表少一列按钮——
 * 都是「空值隐藏入口」，不是渲染成坏掉的控件。
 *
 * 契约里不出现任何目标自己的概念（服务名、端点、令牌格式、配置命名空间 id 都是目标自己的事）：
 * 换一个目标不需要改这里，也不需要改任何消费点。注册在模块求值期完成（见 ./index.tsx 的 import.meta.glob）。
 */

/** 推送结果（HTTP 响应体的通用投影：只有「成不成 / 去哪看 / 为什么还没好」三件事）。 */
export interface SessionPushResult {
  /** 'done' = 已完成，其余值按「还在处理」呈现。 */
  status: string;
  url?: string;
  detail?: string;
}

/** 菜单项与提示的文案（由目标自带，当前语言）。 */
export interface SessionPushWords {
  /** 菜单项标题（例：推送到 XXX）。 */
  action: string;
  done(url: string): string;
  pending(detail: string): string;
  failed(error: string): string;
}

export interface SessionPushTarget {
  /** 机器码，日志与排查用。 */
  id: string;
  /** 这个目标自带的配置命名空间（设置 › 数据与隐私 归这一组列出；服务端没注册时那一组自然少一项）。 */
  namespaces?: readonly string[];
  /** 现在能不能推（例：目标自己的开关没开 → false）。没有这个目标时一律 false。 */
  useAvailable(): boolean;
  useWords(): SessionPushWords;
  push(sessionId: string): Promise<SessionPushResult>;
}

let registered: SessionPushTarget | undefined;

/**
 * 自带目标在模块求值期调用一次（见 ./providers）。重复注册以最后一次为准；
 * 传 undefined 等于「没有推送目标」（单测换装假目标后复原用）。
 */
export function registerSessionPushTarget(target: SessionPushTarget | undefined): void {
  registered = target;
}

/** 当前推送目标；没有就是 undefined（公开发行的缺省形态）。 */
export function sessionPushTarget(): SessionPushTarget | undefined {
  return registered;
}

/** 推送目标自带的配置命名空间（没有目标 → 空数组）。设置分组的 namespaces 列表拼它。 */
export function sessionPushNamespaces(): readonly string[] {
  return registered?.namespaces ?? [];
}
