/**
 * 能力页 tab / 深链解析（components/capabilities/capabilityTabs.ts，设计 cap-design.md §3）：
 * - ?tab= 优先；区块 hash 决定 tab；#tool-<name> 依次查 前台 → 后台 → MCP（带 server）→ 热注册全集，都没有落前台；
 * - 同名工具（calculate 前后台各一份）靠 ?tab 区分；MCP tab 不给滚动锚点（McpPanel 用 focusTool / focusServer 自己定位）；
 * - 地址拼装：capabilityTabHref。
 */
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_TABS,
  DEFAULT_CAPABILITY_TAB,
  capabilityTabHref,
  isCapabilityTab,
  parseCapabilityLocation,
  resolveCapabilityTarget,
  resolveToolTab,
  type CapabilityCatalogs,
} from '../src/components/capabilities/capabilityTabs';

const CATALOGS: CapabilityCatalogs = {
  foreground: ['delegate_task', 'calculate', 'web_search'],
  background: ['shell', 'calculate', 'web_search', 'my_dyn'],
  mcp: { mcp_github_search: 'github-tools' },
  dynamic: ['my_dyn', 'pending_dyn'],
};

describe('parseCapabilityLocation', () => {
  it('合法 ?tab 才收；区块 hash / 行 hash 分开解出；hash 解码', () => {
    expect(parseCapabilityLocation('?tab=mcp', '')).toEqual({ tab: 'mcp' });
    expect(parseCapabilityLocation('?tab=nope', '#agents')).toEqual({ section: 'agents', anchor: 'agents' });
    expect(parseCapabilityLocation('', '#tool-shell')).toEqual({ tool: 'shell', anchor: 'tool-shell' });
    expect(parseCapabilityLocation('tab=background', '#tool-%E5%B7%A5%E5%85%B7')).toEqual({ tab: 'background', tool: '工具', anchor: 'tool-工具' });
    expect(parseCapabilityLocation('', '#tool-')).toEqual({ anchor: 'tool-' });
    expect(parseCapabilityLocation('', '#')).toEqual({});
    expect(parseCapabilityLocation('', '#%E0%A4%A')).toEqual({ anchor: '%E0%A4%A' });
  });

  it('tab 白名单 = 五个区块，默认前台', () => {
    expect(CAPABILITY_TABS).toEqual(['foreground', 'background', 'mcp', 'agents', 'dynamic']);
    expect(DEFAULT_CAPABILITY_TAB).toBe('foreground');
    expect(isCapabilityTab('dynamic')).toBe(true);
    expect(isCapabilityTab('skill')).toBe(false);
    expect(isCapabilityTab(undefined)).toBe(false);
  });
});

describe('resolveToolTab / resolveCapabilityTarget', () => {
  it('工具名查找顺序：前台 → 后台 → MCP → 热注册全集 → 前台兜底', () => {
    expect(resolveToolTab('calculate', CATALOGS)).toEqual({ tab: 'foreground' });
    expect(resolveToolTab('shell', CATALOGS)).toEqual({ tab: 'background' });
    expect(resolveToolTab('mcp_github_search', CATALOGS)).toEqual({ tab: 'mcp', server: 'github-tools' });
    expect(resolveToolTab('pending_dyn', CATALOGS)).toEqual({ tab: 'dynamic' });
    expect(resolveToolTab('ghost', CATALOGS)).toEqual({ tab: 'foreground' });
  });

  it('?tab 优先于 hash；同名工具靠 ?tab 区分；区块 hash 决定 tab；什么都没有 → 前台', () => {
    expect(resolveCapabilityTarget(parseCapabilityLocation('?tab=background', '#tool-calculate'), CATALOGS)).toEqual({ tab: 'background', anchor: 'tool-calculate' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('', '#tool-calculate'), CATALOGS)).toEqual({ tab: 'foreground', anchor: 'tool-calculate' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('', '#background'), CATALOGS)).toEqual({ tab: 'background', anchor: 'background' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('?tab=agents', '#background'), CATALOGS)).toEqual({ tab: 'agents', anchor: 'background' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('', ''), CATALOGS)).toEqual({ tab: 'foreground' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('', '#tool-ghost'), CATALOGS)).toEqual({ tab: 'foreground', anchor: 'tool-ghost' });
  });

  it('MCP：工具行交给 McpPanel（focusTool + focusServer，不给滚动锚点）；区块 hash 照常滚到容器', () => {
    expect(resolveCapabilityTarget(parseCapabilityLocation('', '#tool-mcp_github_search'), CATALOGS)).toEqual({ tab: 'mcp', focusTool: 'mcp_github_search', focusServer: 'github-tools' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('?tab=mcp', '#tool-mcp_unknown'), CATALOGS)).toEqual({ tab: 'mcp', focusTool: 'mcp_unknown' });
    expect(resolveCapabilityTarget(parseCapabilityLocation('', '#mcp'), CATALOGS)).toEqual({ tab: 'mcp', anchor: 'mcp' });
  });
});

describe('capabilityTabHref', () => {
  it('/capabilities?tab=<tab>[#tool-<name>]', () => {
    expect(capabilityTabHref('mcp')).toBe('/capabilities?tab=mcp');
    expect(capabilityTabHref('background', 'calculate')).toBe('/capabilities?tab=background#tool-calculate');
  });
});
