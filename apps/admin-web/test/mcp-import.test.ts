/**
 * 「粘贴 JSON」导入（components/capabilities/mcp/mcpImport.ts + jsonLoose.ts）：
 * 每种写法至少一例——Claude Desktop / Cursor 的 mcpServers、VS Code 的 servers（含 settings.json 的 mcp.servers）、
 * HTTP 型（url / type: http | streamable-http | sse、headers.Authorization）、无外层单条对象（名称要用户填）、
 * 本项目数组写法与配置面 {servers:[…]}、裸映射、README 片段；宽容注释 / 尾逗号 / 单引号；
 * 名称不合规自动 slug 化并提示、已存在标「将跳过」、重名；错误情形给出行列。
 */
import { describe, expect, it } from 'vitest';
import { lineColumnAt, parseLooseJson } from '../src/components/capabilities/mcp/jsonLoose';
import { assessImport, candidateToInput, isNameProblem, parseMcpImport, type McpImportEntry } from '../src/components/capabilities/mcp/mcpImport';

function entries(text: string): McpImportEntry[] {
  const result = parseMcpImport(text);
  if (!result.ok) throw new Error(`parse failed: ${JSON.stringify(result.error)}`);
  return result.entries;
}

describe('jsonLoose', () => {
  it('标准 JSON 与 JSON.parse 一致', () => {
    const text = '{"a": [1, -2.5e3, true, false, null], "b": {"c": "x\\n\\u4e2d\\"y"}}';
    expect(parseLooseJson(text)).toEqual({ ok: true, value: JSON.parse(text) });
  });

  it('宽容：注释、尾逗号、单引号、未加引号的键名；__proto__ 只是普通键', () => {
    const text = `{
      // 行注释
      mcpServers: { /* 块注释 */ 'fs': { command: 'npx', args: ['-y',], }, },
      "__proto__": {"polluted": true},
    }`;
    const result = parseLooseJson(text);
    expect(result.ok).toBe(true);
    const value = (result as { value: Record<string, unknown> }).value;
    expect(value.mcpServers).toEqual({ fs: { command: 'npx', args: ['-y'] } });
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('错误给出行列与种类', () => {
    expect(parseLooseJson('{\n  "a": 1\n  "b": 2\n}')).toMatchObject({ ok: false, error: { code: 'unexpectedChar', line: 3, column: 3, found: '"' } });
    expect(parseLooseJson('{"a": "x')).toMatchObject({ ok: false, error: { code: 'unterminatedString', line: 1, column: 7 } });
    expect(parseLooseJson('{"a": [1, 2')).toMatchObject({ ok: false, error: { code: 'unexpectedEnd' } });
    expect(parseLooseJson('{"a": 1} x')).toMatchObject({ ok: false, error: { code: 'trailingContent', line: 1, column: 10 } });
    expect(parseLooseJson('/* 没闭合 {"a":1}')).toMatchObject({ ok: false, error: { code: 'unterminatedComment' } });
    expect(parseLooseJson('{"a": "\\q"}')).toMatchObject({ ok: false, error: { code: 'badEscape' } });
    expect(parseLooseJson('{"a": undefined}')).toMatchObject({ ok: false, error: { code: 'unexpectedChar', column: 7 } });
    expect(lineColumnAt('ab\ncd', 4)).toEqual({ line: 2, column: 2 });
  });
});

describe('parseMcpImport · 各家写法', () => {
  it('Claude Desktop / Cursor：mcpServers 映射（stdio + env）', () => {
    const result = parseMcpImport(
      JSON.stringify({
        mcpServers: {
          github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'ghp_x', RETRIES: 3 } },
          fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
        },
      }),
    );
    expect(result).toMatchObject({ ok: true, format: 'mcpServers' });
    const [github, fetch] = (result as { entries: McpImportEntry[] }).entries;
    expect(github).toMatchObject({
      name: 'github',
      label: 'github',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: 'ghp_x', RETRIES: '3' },
      enabled: true,
      warnings: [],
    });
    expect(fetch).toMatchObject({ name: 'fetch', transport: 'stdio', command: 'uvx' });
  });

  it('VS Code：servers 映射（type: stdio / http + headers），以及 settings.json 的 mcp.servers；${input:…} 占位提示', () => {
    const text = `{
      "inputs": [{ "type": "promptString", "id": "token", "password": true }],
      "servers": {
        "playwright": { "type": "stdio", "command": "npx", "args": ["@playwright/mcp@latest"] },
        "remote": { "type": "http", "url": "https://api.example.com/mcp", "headers": { "Authorization": "Bearer \${input:token}", "X-Team": "a" } }
      }
    }`;
    const result = parseMcpImport(text);
    expect(result).toMatchObject({ ok: true, format: 'vscode' });
    const [playwright, remote] = (result as { entries: McpImportEntry[] }).entries;
    expect(playwright).toMatchObject({ name: 'playwright', transport: 'stdio', args: ['@playwright/mcp@latest'] });
    expect(remote).toMatchObject({ name: 'remote', transport: 'http', url: 'https://api.example.com/mcp', authHeader: 'Bearer ${input:token}' });
    expect(remote?.warnings).toEqual(expect.arrayContaining(['headersIgnored', 'placeholders']));
    expect(parseMcpImport('{"mcp": {"servers": {"fs": {"command": "npx"}}}}')).toMatchObject({ ok: true, format: 'vscode', entries: [{ name: 'fs' }] });
  });

  it('HTTP 型：url / serverUrl、type: streamable-http；SSE 按 HTTP 接入并提示；http 型带 env 提示忽略', () => {
    const list = entries(`{"mcpServers": {
      "a": {"url": "https://a.dev/mcp"},
      "b": {"type": "streamable-http", "url": "https://b.dev/mcp"},
      "c": {"type": "sse", "url": "https://c.dev/events"},
      "d": {"url": "https://d.dev/sse"},
      "e": {"serverUrl": "https://e.dev/mcp", "env": {"X": "1"}}
    }}`);
    expect(list.map((entry) => entry.transport)).toEqual(['http', 'http', 'http', 'http', 'http']);
    expect(list[0]?.warnings).toEqual([]);
    expect(list[1]?.warnings).toEqual([]);
    expect(list[2]?.warnings).toContain('sseAsHttp');
    expect(list[3]?.warnings).toContain('sseAsHttp');
    expect(list[4]).toMatchObject({ url: 'https://e.dev/mcp', warnings: ['envIgnored'] });
  });

  it('无外层的单条对象：名称为空，要用户填；填了之后可导入', () => {
    const result = parseMcpImport('{"command": "npx", "args": ["-y", "@upstash/context7-mcp"]}');
    expect(result).toMatchObject({ ok: true, format: 'single', entries: [{ name: '', sourceName: '', command: 'npx' }] });
    const [entry] = (result as { entries: McpImportEntry[] }).entries;
    expect(assessImport([entry!], new Set())[0]?.problem).toBe('nameMissing');
    expect(isNameProblem('nameMissing')).toBe(true);
    const named = assessImport([entry!], new Set(), { [entry!.key]: 'context7' })[0]!;
    expect(named.problem).toBeUndefined();
    expect(candidateToInput(named)).toEqual({ name: 'context7', label: 'context7', command: 'npx', args: ['-y', '@upstash/context7-mcp'] });
    // 单条对象自带 name 就用它
    expect(entries('{"name": "docs", "url": "https://x.dev/mcp"}')[0]).toMatchObject({ name: 'docs', transport: 'http' });
  });

  it('本项目数组写法 [{name,label,url|command,args}] 与配置面 {servers:[…]}（authHeader、enabled:false 原样带上）', () => {
    const list = entries(`[
      {"name": "browser", "label": "浏览器操作", "command": "npx", "args": ["-y", "@playwright/mcp@latest"], "enabled": false},
      {"name": "docs", "label": "文档", "url": "https://x.dev/mcp", "authHeader": "Bearer k"}
    ]`);
    expect(list[0]).toMatchObject({ name: 'browser', label: '浏览器操作', enabled: false, warnings: ['disabled'] });
    expect(candidateToInput(list[0]!)).toEqual({ name: 'browser', label: '浏览器操作', enabled: false, command: 'npx', args: ['-y', '@playwright/mcp@latest'] });
    expect(candidateToInput(list[1]!)).toEqual({ name: 'docs', label: '文档', url: 'https://x.dev/mcp', authHeader: 'Bearer k' });
    expect(parseMcpImport('{"servers": [{"name": "docs", "url": "https://x.dev/mcp"}], "prewarm": true}')).toMatchObject({ ok: true, format: 'array' });
  });

  it('裸映射与 README 片段（没有外层花括号，带注释与尾逗号）', () => {
    expect(parseMcpImport('{"fs": {"command": "npx"}, "web": {"url": "https://w.dev/mcp"}}')).toMatchObject({ ok: true, format: 'map', entries: [{ name: 'fs' }, { name: 'web' }] });
    const fragment = `"brave-search": {
      // 需要 BRAVE_API_KEY
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-brave-search",],
    },`;
    expect(parseMcpImport(fragment)).toMatchObject({ ok: true, format: 'map', entries: [{ name: 'brave-search', transport: 'stdio' }] });
    // Zed 写法 command: {path, args}
    expect(entries('{"context": {"command": {"path": "uvx", "args": ["ctx"]}}}')[0]).toMatchObject({ command: 'uvx', args: ['ctx'] });
  });

  it('名称不合规自动 slug 化并提示；cwd / envFile 提示忽略', () => {
    const [entry] = entries('{"mcpServers": {"Brave_Search": {"command": "npx", "cwd": "/tmp", "envFile": ".env"}}}');
    expect(entry).toMatchObject({ sourceName: 'Brave_Search', name: 'brave-search', label: 'Brave_Search' });
    expect(entry?.warnings).toEqual(['renamed', 'cwdIgnored', 'envFileIgnored']);
    // 纯中文名 slug 不出来：不算改名，名称留空等用户填
    const [chinese] = entries('{"mcpServers": {"文档": {"url": "https://x.dev/mcp"}}}');
    expect(chinese).toMatchObject({ name: '', warnings: [] });
  });
});

describe('assessImport · 能否导入', () => {
  it('已存在 → exists（将跳过）；同批重名 → duplicate；改名后解除', () => {
    const list = entries('[{"name": "docs", "url": "https://a.dev/mcp"}, {"name": "fs", "command": "npx"}, {"name": "fs", "command": "uvx"}]');
    const assessed = assessImport(list, new Set(['docs']));
    expect(assessed.map((candidate) => candidate.problem)).toEqual(['exists', undefined, 'duplicate']);
    expect(isNameProblem('exists')).toBe(false);
    const renamed = assessImport(list, new Set(['docs']), { [list[2]!.key]: 'fs-2' });
    expect(renamed.map((candidate) => [candidate.name, candidate.problem])).toEqual([['docs', 'exists'], ['fs', undefined], ['fs-2', undefined]]);
    expect(assessImport(list, new Set(), { [list[0]!.key]: 'Bad Name' })[0]?.problem).toBe('nameInvalid');
  });

  it('条目本身的问题（既无 command 也无 url、url 不是 http(s)、不是对象）不被改名掩盖', () => {
    const list = entries('{"mcpServers": {"a": {"args": ["x"]}, "b": {"url": "ws://b.dev"}, "c": 42}}');
    expect(list.map((entry) => entry.problem)).toEqual(['noTransport', 'badUrl', 'notObject']);
    expect(assessImport(list, new Set(), { [list[0]!.key]: 'z' })[0]?.problem).toBe('noTransport');
  });
});

describe('parseMcpImport · 错误', () => {
  it('空文本 / 语法错误（行列）/ 认不出的结构 / 没有条目', () => {
    expect(parseMcpImport('  \n ')).toEqual({ ok: false, error: { kind: 'empty' } });
    expect(parseMcpImport('{"mcpServers": {\n  "a": {"command": "npx"\n  "b": 1}}')).toEqual({
      ok: false,
      error: { kind: 'syntax', code: 'unexpectedChar', line: 3, column: 3, found: '"' },
    });
    expect(parseMcpImport('{"hello": "world"}')).toEqual({ ok: false, error: { kind: 'unrecognized' } });
    expect(parseMcpImport('"just a string"')).toEqual({ ok: false, error: { kind: 'unrecognized' } });
    expect(parseMcpImport('{"mcpServers": {}}')).toEqual({ ok: false, error: { kind: 'noEntries' } });
  });

  it('片段补花括号后仍错：位置换算回原文', () => {
    const result = parseMcpImport('"fs": {"command": "npx" "x"}');
    expect(result).toMatchObject({ ok: false, error: { kind: 'syntax', line: 1, column: 25 } });
  });
});
