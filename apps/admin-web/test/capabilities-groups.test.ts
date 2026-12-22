/**
 * 能力页工具分组（components/capabilities/toolGroups.ts）：
 * - 后台内建按用途分组（设计 §2.2 的表 + 2026-12-02 浏览器伴读组，表里每个工具只属一组）；表外名字进「其它」；空组不出；组内按表顺序；
 * - 前台按来源分组（内建 → 热注册投影 → 前台直调），空组不出。
 */
import { describe, expect, it } from 'vitest';
import { BACKGROUND_GROUPS, FOREGROUND_GROUP_ORDER, backgroundGroupOf, groupBackgroundTools, groupForegroundTools } from '../src/components/capabilities/toolGroups';

describe('后台分组表', () => {
  it('八组、每个工具只出现一次，覆盖设计表里的 28 个内建工具 + 浏览器伴读 5 个', () => {
    expect(BACKGROUND_GROUPS.map((group) => group.key)).toEqual(['exec', 'search', 'browser', 'memory', 'todo', 'content', 'agents', 'interaction']);
    const all = BACKGROUND_GROUPS.flatMap((group) => group.tools);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(33);
    for (const tool of ['page_section_read', 'page_tour_prepare', 'page_translate', 'page_act', 'page_tabs']) expect(backgroundGroupOf(tool), tool).toBe('browser');
    expect(backgroundGroupOf('find_tools')).toBe('interaction');
    expect(backgroundGroupOf('map_search')).toBe('search');
    expect(backgroundGroupOf('run_subtask')).toBe('agents');
    expect(backgroundGroupOf('brand_new_tool')).toBe('other');
  });

  it('groupBackgroundTools：按表顺序出组、「其它」最后；空组不出；组内按表顺序，表外保持输入顺序', () => {
    const tools = ['zeta', 'web_search', 'shell', 'map_search', 'alpha', 'file_read'].map((name) => ({ name }));
    expect(groupBackgroundTools(tools)).toEqual([
      { key: 'exec', tools: [{ name: 'shell' }, { name: 'file_read' }] },
      { key: 'search', tools: [{ name: 'web_search' }, { name: 'map_search' }] },
      { key: 'other', tools: [{ name: 'zeta' }, { name: 'alpha' }] },
    ]);
    expect(groupBackgroundTools([])).toEqual([]);
  });
});

describe('前台分组', () => {
  it('内建 → 热注册投影 → 前台直调，空组不出，组内保持接口顺序', () => {
    expect(FOREGROUND_GROUP_ORDER).toEqual(['builtin', 'dynamic', 'direct']);
    const tools = [
      { name: 'mcp_x', source: 'direct' as const },
      { name: 'delegate_task', source: 'builtin' as const },
      { name: 'show_card', source: 'builtin' as const },
    ];
    expect(groupForegroundTools(tools)).toEqual([
      { key: 'builtin', tools: [tools[1], tools[2]] },
      { key: 'direct', tools: [tools[0]] },
    ]);
  });
});
