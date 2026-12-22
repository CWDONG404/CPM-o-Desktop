/**
 * 能力 › MCP 服务 tab（components/capabilities/mcp/McpPanel）静态渲染：
 * - 默认折叠（不渲染工具行）；卡头：传输 / 状态 tag、「后台已启用 x / y」、「前台直调 n」、degraded 错误摘要 +「重试」；
 * - focusTool 展开所属 server（只展开那一张），工具行显示原始工具名、去掉 [MCP·x] 前缀的描述；focusServer 同理；
 * - 前台直调：需授权的工具开关禁用、带「需授权」徽标；已选的显示开；接口不可用整列隐藏；配置文件锁定全部置灰；
 * - 后台开关：三层开关接口不可用时显示「—」、整组按钮禁用；全开时「全部启用」禁用；
 * - 工具多于 8 个才有搜索框；空列表 / 接口未接入；英文界面不串中文。
 * 本仓前端测试不带 DOM：renderToStaticMarkup + 预置好缓存的 QueryClient（不发请求），zustand 用 seedStore 播种语言。
 */
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { McpPanel, type McpPanelProps } from '../src/components/capabilities/mcp';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { DIRECT, SERVERS, configDescriptor, docs, seededClient, type SeedOptions } from './mcp-fixtures';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').mcp;
const CJK = /[぀-ヿ一-鿿]/;

function render(props: McpPanelProps = {}, seed: SeedOptions = {}, locale: Locale = 'zh-CN', client?: QueryClient): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client ?? seededClient(seed)}>
      <McpPanel {...props} />
    </QueryClientProvider>,
  );
}

/** 一张 server 卡片的 html（从 <section … data-server="x"> 到下一张卡片）。 */
function cardOf(html: string, name: string): string {
  const start = html.lastIndexOf('<section', html.indexOf(`data-server="${name}"`));
  expect(start, name).toBeGreaterThan(-1);
  const next = html.indexOf('<section', start + 1);
  return next === -1 ? html.slice(start) : html.slice(start, next);
}

/** 一行工具的 html。 */
function rowOf(html: string, tool: string): string {
  const at = html.indexOf(`data-tool="${tool}"`);
  expect(at, tool).toBeGreaterThan(-1);
  const start = html.lastIndexOf('<div', at);
  const next = html.indexOf('data-tool="', at + 10);
  return next === -1 ? html.slice(start) : html.slice(start, html.lastIndexOf('<div', next));
}

/** 某个开关位的 <button role="switch" …>（antd Switch 渲染成 button）。 */
function switchOf(row: string, slot: 'background' | 'direct'): string | undefined {
  return [...row.matchAll(/<button[^>]*role="switch"[^>]*>/g)].map((match) => match[0]).find((tag) => tag.includes(`data-slot="${slot}"`));
}

/** 整组按钮的 <button …>。 */
function bulkButton(card: string, which: 'on' | 'off'): string {
  const tag = new RegExp(`<button[^>]*data-bulk="${which}"[^>]*>`).exec(card)?.[0];
  expect(tag, which).toBeDefined();
  return tag as string;
}

/** antd 按钮会在两个汉字之间自动插空格（「重 试」）：比对按钮文字前先去掉。 */
const squash = (html: string): string => html.replace(/(?<=[一-鿿]) (?=[一-鿿])/g, '');

beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

describe('McpPanel · 默认折叠与卡头', () => {
  const html = render();

  it('每个 server 一张卡，默认全部折叠、不渲染工具行', () => {
    for (const server of SERVERS) expect(cardOf(html, server.name)).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-tool="');
    expect(html).not.toContain('id="tool-mcp_docs_search"');
  });

  it('卡头：显示名 + name、传输 / 状态 tag、后台已启用 x / y、前台直调 n（n>0 才显示）、经 delegate_task 委派', () => {
    const card = cardOf(html, 'docs');
    expect(card).toContain('Docs Search');
    expect(card).toContain('>docs</code>');
    expect(card).toContain('>HTTP<');
    expect(card).toContain(zh.state.connected);
    expect(card).toContain(zh.server.backgroundEnabled(1, 2));
    expect(card).toContain(zh.server.directCount(1));
    expect(card).toContain(zh.server.backgroundVia);
    expect(card).toContain('https://mcp.example.com/mcp');
    const gh = cardOf(html, 'github');
    expect(gh).toContain('>stdio<');
    expect(gh).toContain(zh.server.backgroundEnabled(9, 9));
    expect(gh).not.toContain('data-meta="direct"');
    expect(gh).toContain('npx -y @modelcontextprotocol/server-github');
  });

  it('degraded：错误摘要 +「重试」；启停开关与更多菜单按钮都有 aria-label', () => {
    const card = squash(cardOf(html, 'broken'));
    expect(card).toContain(zh.state.degraded);
    expect(card).toContain('connect ECONNREFUSED 10.0.0.1:443');
    expect(card).toContain(`>${zh.server.retry}<`);
    expect(card).toContain(`aria-label="${zh.server.toggleAria('broken')}"`);
    expect(card).toContain(`aria-label="${zh.server.moreAria('broken')}"`);
    expect(squash(cardOf(html, 'docs'))).not.toContain(zh.server.retry);
  });

  it('顶部：一句说明 +「添加 MCP 服务」+「高级」折叠', () => {
    expect(html).toContain(zh.intro);
    expect(html).toContain(zh.addServer);
    expect(html).toContain(zh.advanced.title);
  });
});

describe('McpPanel · 深链定位', () => {
  it('focusTool：只展开所属 server，目标行带 #tool-<注册名> 锚点；原始工具名 + 去前缀描述', () => {
    const html = render({ focusTool: 'mcp_docs_fetch_page' });
    expect(cardOf(html, 'docs')).toContain('aria-expanded="true"');
    expect(cardOf(html, 'github')).toContain('aria-expanded="false"');
    expect(html).toContain('id="tool-mcp_docs_fetch_page"');
    const row = rowOf(html, 'mcp_docs_fetch_page');
    expect(row).toMatch(/<code class="cpm-mcp-tool-name"[^>]*>fetch-page<\/code>/);
    expect(row).toContain('Fetch one page by URL');
    expect(row).not.toContain('[MCP·');
    expect(rowOf(html, 'mcp_docs_search')).toContain('Full-text search over the docs');
  });

  it('focusServer 展开那张卡；目标不存在时什么都不展开', () => {
    expect(cardOf(render({ focusServer: 'github' }), 'github')).toContain('aria-expanded="true"');
    const none = render({ focusServer: 'nope', focusTool: 'mcp_nope_x' });
    expect(none).not.toContain('aria-expanded="true"');
  });
});

describe('McpPanel · 工具行两个固定位', () => {
  const html = render({ focusServer: 'docs' });

  it('前台直调：需授权的工具开关禁用并带「需授权」徽标；已选的显示开且可用', () => {
    const blocked = rowOf(html, 'mcp_docs_fetch_page');
    expect(blocked).toContain(zh.tools.needsAuth);
    const blockedDirect = switchOf(blocked, 'direct');
    expect(blockedDirect).toContain('disabled=""');
    expect(blockedDirect).toContain('aria-checked="false"');
    const chosen = switchOf(rowOf(html, 'mcp_docs_search'), 'direct');
    expect(chosen).toContain('aria-checked="true"');
    expect(chosen).not.toContain('disabled=""');
    expect(rowOf(html, 'mcp_docs_search')).not.toContain(zh.tools.needsAuth);
  });

  it('后台：三层开关 background 层原样显示；表头先「后台」后「前台直调」', () => {
    expect(switchOf(rowOf(html, 'mcp_docs_search'), 'background')).toContain('aria-checked="true"');
    expect(switchOf(rowOf(html, 'mcp_docs_fetch_page'), 'background')).toContain('aria-checked="false"');
    const card = cardOf(html, 'docs');
    expect(card.indexOf(`>${zh.tools.columnBackground}<`)).toBeGreaterThan(-1);
    expect(card.indexOf(`>${zh.tools.columnBackground}<`)).toBeLessThan(card.indexOf(`>${zh.tools.columnDirect}<`));
    expect(card).toContain(`aria-label="${zh.tools.directAria('fetch-page')}"`);
  });

  it('直调接口不可用（旧服务端）：直调列整列隐藏；清单由配置文件提供：全部置灰', () => {
    const unavailable = render({ focusServer: 'docs' }, { direct: 'error' });
    expect(unavailable).not.toContain('data-slot="direct"');
    expect(unavailable).toContain(zh.tools.directUnavailable);
    expect(render({ focusServer: 'docs' }, { direct: undefined })).not.toContain('data-slot="direct"');
    expect(unavailable).not.toContain(`>${zh.tools.columnDirect}<`);
    expect(cardOf(unavailable, 'docs')).not.toContain('data-meta="direct"');
    const locked = render({ focusServer: 'docs' }, { direct: { ...DIRECT, fileLocked: true } });
    expect(switchOf(rowOf(locked, 'mcp_docs_search'), 'direct')).toContain('disabled=""');
  });

  it('三层开关接口不可用：后台位显示「—」不冒充状态，整组按钮禁用；配置文件锁定：开关显示真实状态但置灰', () => {
    const failed = render({ focusServer: 'docs' }, { switches: 'error' });
    const row = rowOf(failed, 'mcp_docs_search');
    expect(switchOf(row, 'background')).toBeUndefined();
    expect(row).toContain('>—</span>');
    expect(bulkButton(cardOf(failed, 'docs'), 'off')).toContain('disabled=""');
    expect(bulkButton(cardOf(failed, 'docs'), 'on')).toContain('disabled=""');
    const locked = render({ focusServer: 'docs' }, { toolsConfig: configDescriptor('tools', [{ key: 'switchOverrides', value: {}, source: 'file' }]) });
    const lockedSwitch = switchOf(rowOf(locked, 'mcp_docs_search'), 'background');
    expect(lockedSwitch).toContain('aria-checked="true"');
    expect(lockedSwitch).toContain('disabled=""');
  });

  it('全部启用 / 全部停用：已全开时「全部启用」禁用；部分开时两个都可用', () => {
    const both = cardOf(html, 'docs');
    expect(bulkButton(both, 'on')).not.toContain('disabled=""');
    expect(bulkButton(both, 'off')).not.toContain('disabled=""');
    const gh = cardOf(render({ focusServer: 'github' }), 'github');
    expect(bulkButton(gh, 'on')).toContain('disabled=""');
    expect(bulkButton(gh, 'off')).not.toContain('disabled=""');
  });

  it('工具多于 8 个才显示搜索框', () => {
    expect(cardOf(html, 'docs')).not.toContain(`aria-label="${zh.tools.searchAria}"`);
    expect(cardOf(render({ focusServer: 'github' }), 'github')).toContain(`aria-label="${zh.tools.searchAria}"`);
  });

  it('点行打开详情：名称是按钮（aria-label 写明查看详情）；不传 onOpenTool 时只是文本', () => {
    const clickable = render({ focusServer: 'docs', onOpenTool: () => undefined });
    expect(rowOf(clickable, 'mcp_docs_search')).toContain(`aria-label="${zh.tools.openAria('search')}"`);
    expect(rowOf(clickable, 'mcp_docs_search')).toContain('is-clickable');
    expect(rowOf(html, 'mcp_docs_search')).toMatch(/<code class="cpm-mcp-tool-name"[^>]*>search<\/code>/);
    expect(rowOf(html, 'mcp_docs_search')).not.toContain('is-clickable');
  });
});

describe('McpPanel · 空态与语言', () => {
  it('没有 server：空态指路；连接中的空 server 写明在发现工具', () => {
    expect(render({}, { servers: [] })).toContain(zh.empty);
    const connecting = render({ focusServer: 'x' }, { servers: [{ ...docs, name: 'x', state: 'connecting', tools: [], toolCount: 0 }] });
    expect(connecting).toContain(zh.server.noTools.connecting);
  });

  it('英文界面不串中文（测试数据本身是英文）', () => {
    const html = render({ focusServer: 'docs' }, {}, 'en');
    expect(html).toContain(getMessages('en').mcp.server.backgroundEnabled(1, 2));
    expect(CJK.test(html.replace(/<[^>]+>/g, ' '))).toBe(false);
  });
});
