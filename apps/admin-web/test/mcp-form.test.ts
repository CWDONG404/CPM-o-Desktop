/**
 * 「添加 / 编辑 MCP 服务」表单纯函数（components/capabilities/mcp/mcpForm.ts）：
 * - 名称校验 / slug 化（与 core 同一条正则）；
 * - stdio 参数：多行一行一个、单行 shell 风格拆分（引号 / 转义 / 未闭合报错）；formatArgs 回填能原样还原；
 * - 表单 → McpServerInput：新增不带 enabled、编辑名称取原值；鉴权头留空 = 不变、「清除」= ''；
 *   env 已存的键留空 = null（沿用）、整表替换；切换传输类型时隐藏那一侧的密钥一并清掉；
 * - 编辑回填 serverToForm：鉴权头与 env 值一律不回显（旧服务端还回 authHeader 原文也不回显）。
 */
import { describe, expect, it } from 'vitest';
import {
  emptyMcpForm,
  formatArgs,
  formToInput,
  isValidServerName,
  parseArgsText,
  serverToForm,
  slugifyServerName,
  splitShellArgs,
  type McpFormValues,
} from '../src/components/capabilities/mcp/mcpForm';
import type { McpServerStatusView } from '../src/types/api';

const form = (patch: Partial<McpFormValues>): McpFormValues => ({ ...emptyMcpForm(), ...patch });

const stdioView: McpServerStatusView = {
  name: 'github',
  label: 'GitHub',
  url: '',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  envKeys: ['GITHUB_TOKEN'],
  enabled: true,
  state: 'connected',
  toolCount: 0,
  tools: [],
};

const httpView: McpServerStatusView = {
  name: 'docs',
  label: '文档检索',
  url: 'https://mcp.example.com/mcp',
  authHeaderSet: true,
  // 旧服务端还会回显原文：界面也绝不能把它填回输入框
  authHeader: 'Bearer leaked',
  enabled: true,
  state: 'connected',
  toolCount: 0,
  tools: [],
};

describe('server 名', () => {
  it('合法名：小写字母开头、[a-z0-9-]、≤64', () => {
    expect(isValidServerName('brave-search')).toBe(true);
    expect(isValidServerName('a'.repeat(64))).toBe(true);
    expect(isValidServerName('a'.repeat(65))).toBe(false);
    expect(isValidServerName('Brave')).toBe(false);
    expect(isValidServerName('brave_search')).toBe(false);
    expect(isValidServerName('1password')).toBe(false);
  });

  it('slug 化：转小写、下划线 / 空格 / 点换成 -、去重音、数字开头补 mcp-、纯中文给空串', () => {
    expect(slugifyServerName('Brave_Search')).toBe('brave-search');
    expect(slugifyServerName('  My Server.v2  ')).toBe('my-server-v2');
    expect(slugifyServerName('Café')).toBe('cafe');
    expect(slugifyServerName('1Password')).toBe('mcp-1password');
    expect(slugifyServerName('文档检索')).toBe('');
    expect(slugifyServerName('文档 docs')).toBe('docs');
    const long = slugifyServerName(`${'a'.repeat(63)}-b`);
    expect(long.length).toBeLessThanOrEqual(64);
    expect(isValidServerName(long)).toBe(true);
  });
});

describe('stdio 参数', () => {
  it('单行按 shell 风格拆分：引号、转义、多空白', () => {
    expect(splitShellArgs(`-y  @playwright/mcp@latest --browser "google chrome" --name='it''s' a\\ b`)).toEqual({
      ok: true,
      args: ['-y', '@playwright/mcp@latest', '--browser', 'google chrome', '--name=its', 'a b'],
    });
    expect(splitShellArgs(`--msg "say \\"hi\\"" ''`)).toEqual({ ok: true, args: ['--msg', 'say "hi"', ''] });
  });

  it('未闭合的引号报错', () => {
    expect(splitShellArgs('--name "abc')).toEqual({ ok: false, error: 'argsUnterminatedQuote', quote: '"' });
    expect(parseArgsText("--x 'y")).toMatchObject({ ok: false, quote: "'" });
  });

  it('多行 = 一行一个参数（不再拆空格），空行跳过', () => {
    expect(parseArgsText('-y\n@scope/server --flag\n\n  /path with space  \n')).toEqual({
      ok: true,
      args: ['-y', '@scope/server --flag', '/path with space'],
    });
    expect(parseArgsText('   ')).toEqual({ ok: true, args: [] });
  });

  it('formatArgs → parseArgsText 原样还原（短的一行、带空格的加引号、长的一行一个）', () => {
    const cases: string[][] = [
      [],
      ['-y', '@playwright/mcp@latest'],
      ['--name=hello world'],
      ["it's", ''],
      ['--root', '/Users/me/My Projects', '--very-long-flag-name-to-force-multiline', 'x'.repeat(40)],
    ];
    for (const args of cases) {
      const text = formatArgs(args);
      expect(parseArgsText(text), text).toEqual({ ok: true, args });
    }
    expect(formatArgs(['-y', 'pkg'])).toBe('-y pkg');
    expect(formatArgs(['--name=hello world'])).toBe(`'--name=hello world'`);
  });
});

describe('formToInput · 新增', () => {
  it('HTTP：显示名缺省用名称；鉴权头留空不带；不带 enabled（服务端缺省 true）', () => {
    expect(formToInput(form({ name: 'docs', url: ' https://mcp.example.com/mcp ' }))).toEqual({
      ok: true,
      input: { name: 'docs', label: 'docs', url: 'https://mcp.example.com/mcp' },
    });
    expect(formToInput(form({ name: 'docs', label: '文档', url: 'https://x.dev/mcp', authHeader: ' Bearer k ' }))).toEqual({
      ok: true,
      input: { name: 'docs', label: '文档', url: 'https://x.dev/mcp', authHeader: 'Bearer k' },
    });
  });

  it('stdio：参数拆分、env 照填（空值也算显式设置）、空键名行跳过', () => {
    const result = formToInput(
      form({
        name: 'github',
        transport: 'stdio',
        command: ' npx ',
        argsText: '-y @modelcontextprotocol/server-github',
        env: [{ key: 'GITHUB_TOKEN', value: 'ghp_x' }, { key: 'DEBUG', value: '' }, { key: ' ', value: 'ignored' }],
      }),
    );
    expect(result).toEqual({
      ok: true,
      input: {
        name: 'github',
        label: 'github',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: 'ghp_x', DEBUG: '' },
      },
    });
    // 没有 env 行：不带 env 字段
    expect(formToInput(form({ name: 'fs', transport: 'stdio', command: 'npx' }))).toEqual({
      ok: true,
      input: { name: 'fs', label: 'fs', command: 'npx', args: [] },
    });
  });

  it('校验：名称必填 / 不合法 / 重名；URL 必填 / 非 http(s)；命令必填；参数引号未闭合；env 键名不合法 / 重复', () => {
    expect(formToInput(form({ url: 'https://x.dev' }))).toEqual({ ok: false, errors: { name: 'nameRequired' } });
    expect(formToInput(form({ name: 'My_Server', url: 'https://x.dev' }))).toEqual({ ok: false, errors: { name: 'nameInvalid' } });
    expect(formToInput(form({ name: 'docs', url: 'https://x.dev' }), undefined, new Set(['docs']))).toEqual({
      ok: false,
      errors: { name: 'nameTaken' },
    });
    expect(formToInput(form({ name: 'docs' }))).toEqual({ ok: false, errors: { url: 'urlRequired' } });
    expect(formToInput(form({ name: 'docs', url: 'ftp://x.dev' }))).toEqual({ ok: false, errors: { url: 'urlInvalid' } });
    expect(formToInput(form({ name: 'fs', transport: 'stdio', argsText: '"x' }))).toEqual({
      ok: false,
      errors: { command: 'commandRequired', argsText: 'argsUnterminatedQuote' },
    });
    expect(formToInput(form({ name: 'fs', transport: 'stdio', command: 'npx', env: [{ key: '1BAD', value: 'v' }] }))).toEqual({
      ok: false,
      errors: { env: 'envKeyInvalid' },
    });
    expect(
      formToInput(form({ name: 'fs', transport: 'stdio', command: 'npx', env: [{ key: 'A', value: '1' }, { key: 'A', value: '2' }] })),
    ).toEqual({ ok: false, errors: { env: 'envKeyDuplicate' } });
  });
});

describe('serverToForm · 编辑回填不回显密钥', () => {
  it('HTTP：鉴权头输入框为空（旧服务端回显的原文也不填）', () => {
    const values = serverToForm(httpView);
    expect(values).toMatchObject({ name: 'docs', label: '文档检索', transport: 'http', url: 'https://mcp.example.com/mcp', authHeader: '' });
    expect(JSON.stringify(values)).not.toContain('leaked');
  });

  it('stdio：只带出 env 键名，值为空；参数回填成可还原的文本', () => {
    const values = serverToForm(stdioView);
    expect(values).toMatchObject({ transport: 'stdio', command: 'npx', env: [{ key: 'GITHUB_TOKEN', value: '' }] });
    expect(parseArgsText(values.argsText)).toEqual({ ok: true, args: stdioView.args });
  });
});

describe('formToInput · 编辑（PUT 语义）', () => {
  it('名称取原值（表单里改了也不算）；鉴权头留空 = undefined（不变）', () => {
    const values = { ...serverToForm(httpView), name: 'renamed', label: '新名字' };
    expect(formToInput(values, httpView)).toEqual({
      ok: true,
      input: { name: 'docs', label: '新名字', url: 'https://mcp.example.com/mcp' },
    });
  });

  it('鉴权头：填了 = 替换；「清除」= 空串（回退统一 Token）', () => {
    expect(formToInput({ ...serverToForm(httpView), authHeader: 'Bearer new' }, httpView)).toMatchObject({ ok: true, input: { authHeader: 'Bearer new' } });
    expect(formToInput({ ...serverToForm(httpView), clearAuthHeader: true }, httpView)).toMatchObject({ ok: true, input: { authHeader: '' } });
  });

  it('env：已存的键留空 = null（沿用），填了 = 替换，新增键照填，删掉的键不再出现（整表替换）', () => {
    const view = { ...stdioView, envKeys: ['GITHUB_TOKEN', 'OLD'] };
    const values = { ...serverToForm(view) };
    values.env = [
      { key: 'GITHUB_TOKEN', value: '' },
      { key: 'NEW_KEY', value: 'v' },
    ];
    expect(formToInput(values, view)).toMatchObject({ ok: true, input: { env: { GITHUB_TOKEN: null, NEW_KEY: 'v' } } });
    // 全删 = 清空
    expect(formToInput({ ...values, env: [] }, view)).toMatchObject({ ok: true, input: { env: {} } });
  });

  it('切换传输类型：stdio → HTTP 清掉 env；HTTP → stdio 清掉独立鉴权头', () => {
    const toHttp = formToInput({ ...serverToForm(stdioView), transport: 'http', url: 'https://x.dev/mcp' }, stdioView);
    expect(toHttp).toEqual({ ok: true, input: { name: 'github', label: 'GitHub', url: 'https://x.dev/mcp', env: {} } });
    const toStdio = formToInput({ ...serverToForm(httpView), transport: 'stdio', command: 'uvx', argsText: 'mcp-server-fetch' }, httpView);
    expect(toStdio).toEqual({ ok: true, input: { name: 'docs', label: '文档检索', command: 'uvx', args: ['mcp-server-fetch'], authHeader: '' } });
  });
});
