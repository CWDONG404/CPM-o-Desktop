/**
 * 添加 / 编辑 MCP 服务弹窗内容（McpServerDialogBody / McpImportPane）静态渲染（antd Modal 走 portal，不进 SSR，所以直接渲染内容）：
 * - 编辑 HTTP：名称只读；鉴权头输入框为空、占位「已设置 · 留空沿用」、有「清除」——旧服务端回显的鉴权头原文也绝不出现在页面里；
 * - 编辑 stdio：env 只带出键名，值输入框为空、占位「已设置 · 留空沿用」；参数回填；
 * - 添加：表单 / 粘贴 JSON 两种方式切换；mcp.servers 由配置文件提供时整体置灰并说明；
 * - 粘贴 JSON 预览：每条的名称 / 类型 / 命令或 URL，已存在标「已存在，将跳过」且不可勾选，缺名称就地填，提示逐条列出；语法错误给行列。
 */
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { McpImportPane } from '../src/components/capabilities/mcp/McpImportPane';
import { McpServerDialogBody } from '../src/components/capabilities/mcp/McpServerDialog';
import { assessImport, parseMcpImport } from '../src/components/capabilities/mcp/mcpImport';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { McpServerStatusView } from '../src/types/api';
import { configDescriptor, docs, github, seededClient, type SeedOptions } from './mcp-fixtures';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').mcp;
const noop = (): void => undefined;
const squash = (html: string): string => html.replace(/(?<=[一-鿿]) (?=[一-鿿])/g, '');
/** React 静态渲染会转义文本里的 & " ' < >：文案含这些字符时按转义后比对。 */
const esc = (text: string): string => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function render(node: JSX.Element, seed: SeedOptions = {}): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  return squash(
    renderToStaticMarkup(
      <QueryClientProvider client={seededClient(seed)}>
        {node}
      </QueryClientProvider>,
    ),
  );
}

/** 所有 <input …> / <textarea …> 标签。 */
const inputs = (html: string): string[] => [...html.matchAll(/<(?:input|textarea)[^>]*>/g)].map((match) => match[0]);

beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

describe('编辑：不回显密钥', () => {
  // 旧服务端还会回显 authHeader 原文：界面也不能把它填进任何输入框
  const legacy: McpServerStatusView = { ...docs, authHeader: 'Bearer leaked-secret' };

  it('HTTP：名称只读；鉴权头为空、占位「已设置 · 留空沿用」、可「清除」；原文不出现', () => {
    const html = render(<McpServerDialogBody server={legacy} onClose={noop} />);
    expect(html).not.toContain('leaked-secret');
    const name = inputs(html).find((tag) => tag.includes('value="docs"'));
    expect(name).toContain('disabled=""');
    const password = inputs(html).find((tag) => tag.includes('type="password"'));
    expect(password).toContain(`placeholder="${zh.form.authHeaderKeep}"`);
    expect(password).toContain('value=""');
    expect(html).toContain(`aria-label="${zh.form.authHeaderClearAria}"`);
    expect(html).toContain(zh.form.nameReadonly);
    // 编辑只有表单：没有「粘贴 JSON」切换
    expect(html).not.toContain(zh.dialog.modeJson);
    expect(html).toContain(`>${zh.dialog.save}<`);
  });

  it('HTTP 没设过独立鉴权头：普通占位、没有「清除」', () => {
    const html = render(<McpServerDialogBody server={{ ...docs, authHeaderSet: false }} onClose={noop} />);
    expect(inputs(html).find((tag) => tag.includes('type="password"'))).toContain(`placeholder="${zh.form.authHeaderPlaceholder}"`);
    expect(html).not.toContain(`aria-label="${zh.form.authHeaderClearAria}"`);
  });

  it('stdio：env 只带出键名，值为空、占位「已设置 · 留空沿用」；参数回填成一行', () => {
    const html = render(<McpServerDialogBody server={github} onClose={noop} />);
    expect(inputs(html).some((tag) => tag.includes('value="GITHUB_TOKEN"'))).toBe(true);
    const value = inputs(html).find((tag) => tag.includes('type="password"'));
    expect(value).toContain(`placeholder="${zh.form.envKeep}"`);
    expect(value).toContain('value=""');
    expect(html).toContain('-y @modelcontextprotocol/server-github</textarea>');
    expect(html).toContain(`aria-label="${zh.form.envRemoveAria('GITHUB_TOKEN')}"`);
    expect(html).toContain(zh.form.argsParsed(2));
  });
});

describe('添加', () => {
  it('表单 / 粘贴 JSON 两种方式；名称可编辑；主按钮「添加」', () => {
    const html = render(<McpServerDialogBody onClose={noop} />);
    expect(html).toContain(zh.dialog.modeForm);
    expect(html).toContain(zh.dialog.modeJson);
    expect(html).toContain(esc(zh.form.nameHelp));
    expect(html).toContain(`>${zh.dialog.add}<`);
    expect(html).not.toMatch(/<button[^>]*type="button"[^>]*class="[^"]*ant-btn-primary[^"]*"[^>]*disabled=""/);
  });

  it('mcp.servers 由配置文件提供：顶部说明 + 主按钮禁用', () => {
    const locked = configDescriptor('mcp', [{ key: 'servers', value: [], source: 'file' }]);
    const html = render(<McpServerDialogBody onClose={noop} />, { mcpConfig: locked });
    expect(html).toContain('/etc/cpm/harness.yaml');
    expect(html).toMatch(/<button[^>]*class="[^"]*ant-btn-primary[^"]*"[^>]*disabled=""/);
  });
});

describe('粘贴 JSON 预览', () => {
  const text = `{
    // Claude Desktop 写法
    "mcpServers": {
      "docs": { "url": "https://mcp.example.com/mcp" },
      "Brave_Search": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-brave-search"] },
      "events": { "type": "sse", "url": "https://events.example.com/sse" },
      "文档": { "command": "uvx", "args": ["docs-mcp"] },
    },
  }`;
  const result = parseMcpImport(text);
  const entries = result.ok ? result.entries : [];
  const candidates = assessImport(entries, new Set(['docs']));
  const selected = new Set(candidates.filter((candidate) => candidate.problem === undefined).map((candidate) => candidate.key));

  function renderPane(overrides: Partial<Parameters<typeof McpImportPane>[0]> = {}): string {
    return render(
      <McpImportPane
        text={text}
        onTextChange={noop}
        result={result}
        candidates={candidates}
        selected={selected}
        onSelect={noop}
        onRename={noop}
        editedKeys={new Set()}
        {...overrides}
      />,
    );
  }

  it('列出每条的名称、类型、命令或 URL；已存在标「已存在，将跳过」且不可勾选', () => {
    const html = renderPane();
    expect(html).toContain(zh.import.found(4, 2));
    const docsRow = html.slice(html.indexOf('data-candidate="0"'), html.indexOf('data-candidate="1"'));
    expect(docsRow).toContain(zh.import.problem.exists);
    expect(docsRow).toMatch(/<input[^>]*class="ant-checkbox-input"[^>]*disabled=""|<input[^>]*disabled=""[^>]*class="ant-checkbox-input"/);
    expect(html).toContain('npx -y @modelcontextprotocol/server-brave-search');
    expect(html).toContain('https://events.example.com/sse');
  });

  it('不合规的名称已 slug 化并提示；SSE 提示按 HTTP 接入；slug 不出来的名称就地填', () => {
    const html = renderPane();
    expect(html).toContain('brave-search');
    expect(html).toContain(zh.import.warning.renamed('Brave_Search', 'brave-search'));
    expect(html).toContain(zh.import.warning.sseAsHttp);
    expect(html).toContain(`aria-label="${zh.import.nameAria(4)}"`);
    expect(html).toContain(zh.import.problem.nameMissing);
  });

  it('语法错误：给出行列', () => {
    const broken = parseMcpImport('{\n  "mcpServers": {\n    "a": {"command": "npx"}\n    "b": {}\n  }\n}');
    const html = renderPane({ result: broken, candidates: [] });
    expect(html).toContain(esc(zh.import.errors.syntax(4, 5, zh.import.syntax.unexpectedChar('"'))));
  });
});
