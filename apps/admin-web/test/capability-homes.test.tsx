/**
 * 能力 / 设置去重（components/settings/capabilityHomes.ts + CapabilityNotice）：
 * - 隐藏字段表里的每个键都真实存在于注册表（对照 docs/config-reference.md 的 namespace 表格）；o5-adapter 14 个、brain-tools 22 个、tools 2 个、mcp 2 个；
 *   reading-companion 不在表里（12-04 起浏览器伴读在设置自己的分组，插件总开关由伴读面板自绘）；伴读卡片在能力页的地址 readingCompanionCapabilityHref；
 * - 隐藏字段 → 能力页 tab（+ 工具行锚点）深链，前后台同名工具靠 ?tab 区分；非隐藏字段 → undefined；
 * - 提示条：CapabilityNotice 带「去能力页」深链；六语文案齐全。
 */
import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { CapabilityNotice } from '../src/components/settings/CapabilityNotice';
import {
  BRAIN_SWITCH_TOOLS,
  CAPABILITIES_PATH,
  CAPABILITY_MANAGED_FIELDS,
  CAPABILITY_SECTIONS,
  FOREGROUND_EXTRA_SWITCHES,
  FOREGROUND_SWITCH_TOOLS,
  READING_COMPANION_TOOL,
  readingCompanionCapabilityHref,
  capabilityHref,
  capabilityHrefFor,
  hiddenFieldsOf,
  isCapabilityManaged,
  toolAnchor,
} from '../src/components/settings/capabilityHomes';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const REFERENCE_FILE = path.resolve(__dirname, '../../../docs/config-reference.md');

/** docs/config-reference.md：namespace → 字段键集合（表格首列 `key`）。 */
function referenceKeys(): Record<string, Set<string>> {
  const out: Record<string, Set<string>> = {};
  let current: string | undefined;
  for (const line of fs.readFileSync(REFERENCE_FILE, 'utf8').split('\n')) {
    const heading = /^## `([^`]+)`\s*$/.exec(line);
    if (heading) {
      current = heading[1];
      out[current!] = new Set();
      continue;
    }
    const row = current !== undefined ? /^\| `([^`]+)` \|/.exec(line) : null;
    if (row) out[current!]!.add(row[1]!);
  }
  return out;
}

/** 静态渲染前先把语言播进 zustand 初始状态（describe 体里就会渲染，早于 beforeEach）。 */
function render(node: JSX.Element): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  return renderToStaticMarkup(<MemoryRouter>{node}</MemoryRouter>);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('CAPABILITY_MANAGED_FIELDS 纯数据', () => {
  const reference = referenceKeys();
  it('隐藏字段都真实存在于注册表（docs/config-reference.md），且 o5-adapter 14 / brain-tools 22 / tools 2 / mcp 2；reading-companion 不归能力页', () => {
    for (const [namespace, fields] of Object.entries(CAPABILITY_MANAGED_FIELDS)) {
      const known = reference[namespace];
      expect(known, namespace).toBeDefined();
      for (const key of Object.keys(fields)) expect(known!.has(key), `${namespace}.${key}`).toBe(true);
    }
    expect(hiddenFieldsOf('o5-adapter')).toHaveLength(14);
    expect(hiddenFieldsOf('brain-tools')).toHaveLength(22);
    // 浏览器伴读（12-04）：整面归设置 › 浏览器伴读（总开关由伴读面板自绘，分组 exclude 排掉），不在能力页隐藏表里
    expect(hiddenFieldsOf('reading-companion')).toEqual([]);
    expect(isCapabilityManaged('reading-companion', 'enabled')).toBe(false);
    expect(isCapabilityManaged('reading-companion', 'port')).toBe(false);
    expect(isCapabilityManaged('reading-companion', 'token')).toBe(false);
    expect([...hiddenFieldsOf('tools')].sort()).toEqual(['descriptionOverrides', 'switchOverrides']);
    expect(hiddenFieldsOf('brain')).toEqual([]);
    expect([...hiddenFieldsOf('mcp')].sort()).toEqual(['apiKey', 'servers']);
    // MCP 的启动预热 / 插件总开关不归能力页
    expect(isCapabilityManaged('mcp', 'prewarm')).toBe(false);
    // 端点 / 密钥这类工具服务参数不隐藏
    expect(isCapabilityManaged('brain-tools', 'tavilyApiKey')).toBe(false);
    expect(isCapabilityManaged('o5-adapter', 'backendWsUrl')).toBe(false);
  });

  it('前台 12 个工具开关（含 map_search / retrieve_memory / open_url / take_photo / 浏览器伴读）+ 2 个关联开关 = 14；关联开关挂在 delegate_task / show_card 下；后台 22 个开关（含 map_search / find_tools / 伴读三个）各对应一个代表工具', () => {
    expect(Object.keys(FOREGROUND_SWITCH_TOOLS)).toHaveLength(12);
    expect(FOREGROUND_SWITCH_TOOLS.memoryRetrieveEnabled).toBe('retrieve_memory');
    expect(FOREGROUND_SWITCH_TOOLS.openUrlEnabled).toBe('open_url');
    expect(FOREGROUND_SWITCH_TOOLS.photoEnabled).toBe('take_photo');
    // 一个开关管 page_read / page_highlight / page_tour 三个前台工具，代表工具 page_read（它那一行的主开关；设置里「启用浏览器伴读」也写它）
    expect(FOREGROUND_SWITCH_TOOLS.readingCompanionEnabled).toBe('page_read');
    expect(READING_COMPANION_TOOL).toBe('page_read');
    expect(FOREGROUND_EXTRA_SWITCHES).toEqual({ delegate_task: ['queryTaskProgressEnabled'], show_card: ['contentBlockEnabled'] });
    expect(Object.keys(BRAIN_SWITCH_TOOLS)).toHaveLength(22);
    expect(new Set(Object.values(BRAIN_SWITCH_TOOLS)).size).toBe(22);
    expect(BRAIN_SWITCH_TOOLS.mapSearchEnabled).toBe('map_search');
    expect(BRAIN_SWITCH_TOOLS.findToolsEnabled).toBe('find_tools');
    // 伴读后台工具：读长文 + 备剧本共用 pageReadEnabled、代操作 + 标签页共用 pageActEnabled，各取第一个工具作代表
    expect(BRAIN_SWITCH_TOOLS.pageReadEnabled).toBe('page_section_read');
    expect(BRAIN_SWITCH_TOOLS.pageTranslateEnabled).toBe('page_translate');
    expect(BRAIN_SWITCH_TOOLS.pageActEnabled).toBe('page_act');
  });

  it('深链：隐藏字段 → /capabilities?tab=<区块>#tool-<工具名>（关联开关落在所属工具行，同名工具靠 tab 区分）；tools 的两个 JSON → 前台 tab；mcp 两项 → MCP tab；非隐藏字段 → undefined', () => {
    expect(capabilityHrefFor('o5-adapter', 'delegateTaskEnabled')).toBe('/capabilities?tab=foreground#tool-delegate_task');
    expect(capabilityHrefFor('o5-adapter', 'contentBlockEnabled')).toBe('/capabilities?tab=foreground#tool-show_card');
    expect(capabilityHrefFor('o5-adapter', 'calculateEnabled')).toBe('/capabilities?tab=foreground#tool-calculate');
    expect(capabilityHrefFor('brain-tools', 'calculateEnabled')).toBe('/capabilities?tab=background#tool-calculate');
    expect(capabilityHrefFor('o5-adapter', 'searchEnabled')).toBe('/capabilities?tab=foreground#tool-web_search');
    expect(capabilityHrefFor('brain-tools', 'webSearchEnabled')).toBe('/capabilities?tab=background#tool-web_search');
    expect(capabilityHrefFor('o5-adapter', 'mapSearchEnabled')).toBe('/capabilities?tab=foreground#tool-map_search');
    expect(capabilityHrefFor('brain-tools', 'mapSearchEnabled')).toBe('/capabilities?tab=background#tool-map_search');
    expect(capabilityHrefFor('brain-tools', 'todoEnabled')).toBe('/capabilities?tab=background#tool-todo_upsert');
    expect(capabilityHrefFor('brain-tools', 'findToolsEnabled')).toBe('/capabilities?tab=background#tool-find_tools');
    expect(capabilityHrefFor('o5-adapter', 'readingCompanionEnabled')).toBe('/capabilities?tab=foreground#tool-page_read');
    expect(capabilityHrefFor('reading-companion', 'enabled')).toBeUndefined();
    expect(capabilityHrefFor('reading-companion', 'port')).toBeUndefined();
    // 能力页「前台工具」顶部的伴读卡片
    expect(readingCompanionCapabilityHref()).toBe('/capabilities?tab=foreground#reading-companion');
    expect(capabilityHrefFor('brain-tools', 'pageActEnabled')).toBe('/capabilities?tab=background#tool-page_act');
    expect(capabilityHrefFor('tools', 'switchOverrides')).toBe('/capabilities?tab=foreground');
    expect(capabilityHrefFor('mcp', 'servers')).toBe('/capabilities?tab=mcp');
    expect(capabilityHrefFor('mcp', 'apiKey')).toBe('/capabilities?tab=mcp');
    expect(capabilityHrefFor('brain', 'endpoint')).toBeUndefined();
    expect(capabilityHrefFor('o5-adapter', undefined)).toBeUndefined();
    expect(capabilityHref()).toBe(CAPABILITIES_PATH);
    expect(capabilityHref(CAPABILITY_SECTIONS.agents)).toBe('/capabilities?tab=agents');
    expect(capabilityHref('tool-shell')).toBe('/capabilities#tool-shell');
    expect(capabilityHref('tool-shell', 'background')).toBe('/capabilities?tab=background#tool-shell');
    expect(toolAnchor('shell')).toBe('tool-shell');
  });
});

describe('CapabilityNotice', () => {
  it('提示条带「去能力页」按钮与锚点深链', () => {
    const notice = render(<CapabilityNotice text="x" href="/capabilities?tab=background#tool-shell" />);
    expect(notice).toContain('data-href="/capabilities?tab=background#tool-shell"');
    expect(notice).toContain('去能力页');
  });
  for (const locale of LOCALES) {
    it(`${locale}：去重相关文案齐全`, () => {
      const t = getMessages(locale).settings;
      expect(t.capabilityNotice.fieldMoved('X')).toContain('X');
      expect(t.capabilityNotice.goCapabilities.trim()).not.toBe('');
    });
  }
});
