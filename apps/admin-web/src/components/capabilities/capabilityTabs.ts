/**
 * 能力页 tab 与深链解析（纯函数，无 React；ToolsPage / 总览条 / 单测共用）。
 *
 * 深链兼容（设计 cap-design.md §3）：
 * - 新增 `?tab=<foreground|background|mcp|agents|dynamic>`；保留区块 hash `#foreground …` 与行 hash `#tool-<name>`；
 * - 解析顺序：有合法 `?tab` 就用；否则区块 hash 决定 tab；`#tool-<name>` 依次在
 *   前台目录 → 后台（内建 / 热注册）→ MCP（切 mcp tab 并展开所属 server）里找，
 *   再找不到时看热注册全集（待审核 / 已停用的候选只在「热注册」tab 里，旧页面的卡片锚点照样落得到），都没有就落前台 tab；
 * - 页面只渲染当前 tab，行 id 只在当前 tab 里唯一。
 */
import { CAPABILITY_SECTIONS, capabilityHref, toolAnchor, type CapabilitySection } from '../settings/capabilityHomes';

/** tab 名 = 区块锚点名（foreground / background / mcp / agents / dynamic）。 */
export type CapabilityTab = CapabilitySection;

/** tab 顺序（= 页面 Tabs 顺序）。 */
export const CAPABILITY_TABS: readonly CapabilityTab[] = ['foreground', 'background', 'mcp', 'agents', 'dynamic'];

export const DEFAULT_CAPABILITY_TAB: CapabilityTab = 'foreground';

const TOOL_ANCHOR_PREFIX = toolAnchor('');

export function isCapabilityTab(value: unknown): value is CapabilityTab {
  return typeof value === 'string' && (CAPABILITY_TABS as readonly string[]).includes(value);
}

/** URL 里与能力页有关的部分（search + hash 解出来的原始意图，还没对照工具目录）。 */
export interface CapabilityLocation {
  /** 合法的 `?tab=`。 */
  tab?: CapabilityTab;
  /** 区块 hash（`#foreground` 等）。 */
  section?: CapabilityTab;
  /** 行 hash `#tool-<name>` 里的工具名。 */
  tool?: string;
  /** hash 原文解码后的 id（滚动定位用；没有 hash 时缺省）。 */
  anchor?: string;
}

export function parseCapabilityLocation(search: string, hash: string): CapabilityLocation {
  const params = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const tabParam = params.get('tab');
  const out: CapabilityLocation = {};
  if (isCapabilityTab(tabParam)) out.tab = tabParam;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw === '') return out;
  let anchor: string;
  try {
    anchor = decodeURIComponent(raw);
  } catch {
    anchor = raw;
  }
  out.anchor = anchor;
  const section = (Object.values(CAPABILITY_SECTIONS) as string[]).includes(anchor) ? (anchor as CapabilityTab) : undefined;
  if (section !== undefined) out.section = section;
  else if (anchor.startsWith(TOOL_ANCHOR_PREFIX) && anchor.length > TOOL_ANCHOR_PREFIX.length) out.tool = anchor.slice(TOOL_ANCHOR_PREFIX.length);
  return out;
}

/** `#tool-<name>` 查找用的工具目录（工具名集合）。 */
export interface CapabilityCatalogs {
  /** GET /tools/foreground 的全部工具名（内建 / 热注册投影 / 前台直调）。 */
  foreground: readonly string[];
  /** 后台 tab 列出的工具名（内建 + 已批准 / 已启用的热注册；不含 MCP）。 */
  background: readonly string[];
  /** MCP 工具注册名 → 所属 server 名。 */
  mcp: Readonly<Record<string, string>>;
  /** 热注册全集（任何状态）。 */
  dynamic: readonly string[];
}

/** 解析结果：落哪个 tab、滚到哪个锚点、MCP tab 要展开谁。 */
export interface CapabilityTarget {
  tab: CapabilityTab;
  /** 要滚动定位的元素 id（区块容器或工具行）；MCP 工具行由 McpPanel 自己定位，这里缺省。 */
  anchor?: string;
  focusTool?: string;
  focusServer?: string;
}

/** 工具名 → 所在 tab（前台 → 后台 → MCP → 热注册全集 → 前台兜底）。 */
export function resolveToolTab(tool: string, catalogs: CapabilityCatalogs): { tab: CapabilityTab; server?: string } {
  if (catalogs.foreground.includes(tool)) return { tab: 'foreground' };
  if (catalogs.background.includes(tool)) return { tab: 'background' };
  const server = catalogs.mcp[tool];
  if (server !== undefined) return { tab: 'mcp', server };
  if (catalogs.dynamic.includes(tool)) return { tab: 'dynamic' };
  return { tab: DEFAULT_CAPABILITY_TAB };
}

export function resolveCapabilityTarget(location: CapabilityLocation, catalogs: CapabilityCatalogs): CapabilityTarget {
  const { tool, section, anchor } = location;
  const byTool = tool !== undefined ? resolveToolTab(tool, catalogs) : undefined;
  const tab = location.tab ?? section ?? byTool?.tab ?? DEFAULT_CAPABILITY_TAB;
  if (tab === 'mcp') {
    if (tool === undefined) return { tab, ...(anchor !== undefined ? { anchor } : {}) };
    const server = catalogs.mcp[tool];
    return { tab, focusTool: tool, ...(server !== undefined ? { focusServer: server } : {}) };
  }
  return { tab, ...(anchor !== undefined ? { anchor } : {}) };
}

/** 能力页某 tab（可带工具行）的站内地址：`/capabilities?tab=<tab>[#tool-<name>]`。 */
export function capabilityTabHref(tab: CapabilityTab, tool?: string): string {
  return capabilityHref(tool === undefined ? undefined : toolAnchor(tool), tab);
}
