/**
 * MCP server 视图纯函数（utils/mcpServer.ts）：
 * - serverTransportText：stdio 显示启动命令，HTTP 原样显示 url（不做任何服务商特判）；
 * - isStdioServer：有非空 command 即 stdio 型；
 * - stripMcpDescriptionPrefix：去掉任务模型工具面描述里 core 加的 `[MCP·<显示名>] ` 前缀（只去开头那一个）；
 * - serverToolNames / findMcpTool / filterMcpTools：按注册名取开关、深链定位所属 server、工具搜索。
 * 2026-10-15 起写入走按条接口，toConfigEntry（整组回写 mcp.servers）已删除——它会抹掉不回显的鉴权头与 env。
 */
import { describe, expect, it } from 'vitest';
import type { McpServerStatusView } from '../src/types/api';
import * as mcpServer from '../src/utils/mcpServer';
import {
  filterMcpTools,
  findMcpTool,
  isStdioServer,
  serverToolNames,
  serverTransportText,
  stripMcpDescriptionPrefix,
} from '../src/utils/mcpServer';

const browser: McpServerStatusView = {
  name: 'browser',
  label: '浏览器操作（Playwright MCP）',
  url: '',
  command: 'npx',
  args: ['-y', '@playwright/mcp@latest', '--browser', 'chrome'],
  enabled: false,
  state: 'disabled',
  toolCount: 0,
  tools: [],
};

const http: McpServerStatusView = {
  name: 'docs',
  label: '文档检索',
  url: 'https://mcp.example.com/mcp?x=1',
  enabled: true,
  authHeaderSet: true,
  state: 'degraded',
  toolCount: 2,
  tools: [
    { name: 'search', registeredName: 'mcp_docs_search', description: 'Full-text search over docs' },
    { name: 'fetch-page', registeredName: 'mcp_docs_fetch_page', description: '读取一页' },
  ],
  lastError: '连接失败',
  connectedAt: 1,
};

describe('serverTransportText / isStdioServer', () => {
  it('stdio 显示完整启动命令；HTTP 原样显示 url', () => {
    expect(serverTransportText(browser)).toEqual({ kind: 'stdio', detail: 'npx -y @playwright/mcp@latest --browser chrome' });
    expect(serverTransportText(http)).toEqual({ kind: 'HTTP', detail: 'https://mcp.example.com/mcp?x=1' });
  });

  it('有非空 command 才算 stdio 型', () => {
    expect(isStdioServer(browser)).toBe(true);
    expect(isStdioServer(http)).toBe(false);
    expect(isStdioServer({ command: '' })).toBe(false);
  });
});

describe('stripMcpDescriptionPrefix', () => {
  it('去掉开头的 [MCP·显示名] 前缀，其它原样', () => {
    expect(stripMcpDescriptionPrefix('[MCP·文档检索] Full-text search')).toBe('Full-text search');
    expect(stripMcpDescriptionPrefix('  [MCP·a b] x [MCP·c] y')).toBe('x [MCP·c] y');
    expect(stripMcpDescriptionPrefix('Plain description')).toBe('Plain description');
    expect(stripMcpDescriptionPrefix('')).toBe('');
  });
});

describe('serverToolNames / findMcpTool / filterMcpTools', () => {
  it('注册名清单与按注册名反查所属 server', () => {
    expect(serverToolNames(http)).toEqual(['mcp_docs_search', 'mcp_docs_fetch_page']);
    expect(findMcpTool([browser, http], 'mcp_docs_fetch_page')).toEqual({ server: http, tool: http.tools[1] });
    expect(findMcpTool([browser, http], 'mcp_other_x')).toBeUndefined();
  });

  it('搜索原始名 / 注册名 / 描述，大小写不敏感；空查询返回全部', () => {
    expect(filterMcpTools(http.tools, '  ').map((tool) => tool.name)).toEqual(['search', 'fetch-page']);
    expect(filterMcpTools(http.tools, 'FETCH').map((tool) => tool.name)).toEqual(['fetch-page']);
    expect(filterMcpTools(http.tools, 'mcp_docs_search').map((tool) => tool.name)).toEqual(['search']);
    expect(filterMcpTools(http.tools, '一页').map((tool) => tool.name)).toEqual(['fetch-page']);
    expect(filterMcpTools(http.tools, 'nothing')).toEqual([]);
  });

  it('不再导出整组回写用的 toConfigEntry', () => {
    expect('toConfigEntry' in mcpServer).toBe(false);
  });
});
