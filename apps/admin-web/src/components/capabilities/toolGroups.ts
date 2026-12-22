/**
 * 能力页工具分组（纯数据 + 纯函数，无 React）：
 * - 后台 tab 的内建工具按用途分组（设计 cap-design.md §2.2 的表）；不在表里的名字进「其它」；
 * - 前台 tab 按来源分组（内建 / 热注册投影 / 前台直调）。
 * 空组一律不出；组内先按表里顺序、表外的保持输入顺序。
 */
import type { ForegroundToolSource } from '@cpmo/protocol';

export type BackgroundGroupKey = 'exec' | 'search' | 'browser' | 'memory' | 'todo' | 'content' | 'agents' | 'interaction' | 'other';

/** 后台内建工具分组表（顺序 = 页面顺序；「其它」兜底不在表里）。 */
export const BACKGROUND_GROUPS: ReadonlyArray<{ key: Exclude<BackgroundGroupKey, 'other'>; tools: readonly string[] }> = [
  { key: 'exec', tools: ['shell', 'file_read', 'file_write', 'open_path'] },
  { key: 'search', tools: ['web_search', 'read_web', 'map_search'] },
  // 浏览器伴读（2026-12-02）：用户自己 Chrome 里的网页——读长文 / 备剧本、翻译、代操作 / 标签页
  { key: 'browser', tools: ['page_section_read', 'page_tour_prepare', 'page_translate', 'page_act', 'page_tabs'] },
  { key: 'memory', tools: ['search_memory', 'memory_l1_update', 'note_save'] },
  { key: 'todo', tools: ['todo_upsert', 'todo_list', 'cron_schedule'] },
  { key: 'content', tools: ['publish_content_block', 'show_canvas', 'update_canvas', 'favorite_canvas', 'list_canvas_templates'] },
  { key: 'agents', tools: ['run_agent', 'agent_status', 'agent_run_detail', 'cancel_agent', 'scan_local_agents', 'run_subtask'] },
  { key: 'interaction', tools: ['ask_user', 'calculate', 'find_tools', 'front_dynamic_tool'] },
];

const GROUP_BY_TOOL: ReadonlyMap<string, Exclude<BackgroundGroupKey, 'other'>> = new Map(
  BACKGROUND_GROUPS.flatMap((group) => group.tools.map((tool) => [tool, group.key] as const)),
);

const ORDER_IN_GROUP: ReadonlyMap<string, number> = new Map(BACKGROUND_GROUPS.flatMap((group) => group.tools.map((tool, index) => [tool, index] as const)));

/** 内建工具所属分组；表外名字 → 'other'。 */
export function backgroundGroupOf(name: string): BackgroundGroupKey {
  return GROUP_BY_TOOL.get(name) ?? 'other';
}

export interface ToolGroup<K extends string, T> {
  key: K;
  tools: T[];
}

/** 内建工具 → 分组（按表顺序，「其它」最后；空组不出；组内按表里顺序，表外的保持输入顺序）。 */
export function groupBackgroundTools<T extends { name: string }>(tools: readonly T[]): Array<ToolGroup<BackgroundGroupKey, T>> {
  const buckets = new Map<BackgroundGroupKey, T[]>();
  for (const tool of tools) {
    const key = backgroundGroupOf(tool.name);
    const bucket = buckets.get(key) ?? [];
    bucket.push(tool);
    buckets.set(key, bucket);
  }
  const order: BackgroundGroupKey[] = [...BACKGROUND_GROUPS.map((group) => group.key), 'other'];
  return order.flatMap((key) => {
    const bucket = buckets.get(key);
    if (bucket === undefined || bucket.length === 0) return [];
    const sorted = key === 'other' ? bucket : [...bucket].sort((left, right) => (ORDER_IN_GROUP.get(left.name) ?? 0) - (ORDER_IN_GROUP.get(right.name) ?? 0));
    return [{ key, tools: sorted }];
  });
}

/** 前台 tab 的分组顺序：内建 → 热注册投影 → 前台直调。 */
export const FOREGROUND_GROUP_ORDER: readonly ForegroundToolSource[] = ['builtin', 'dynamic', 'direct'];

/** 前台工具 → 按来源分组（空组不出；组内保持接口顺序）。 */
export function groupForegroundTools<T extends { source: ForegroundToolSource }>(tools: readonly T[]): Array<ToolGroup<ForegroundToolSource, T>> {
  return FOREGROUND_GROUP_ORDER.flatMap((key) => {
    const bucket = tools.filter((tool) => tool.source === key);
    return bucket.length === 0 ? [] : [{ key, tools: bucket }];
  });
}
