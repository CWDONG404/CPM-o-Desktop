/**
 * 大脑原生工具单测（native-tools.ts）：read_web 正文提取 + 折叠式错误回填、
 * file_read/file_write 工作区限制（路径穿越防护）与大结果工件落库。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { FILE_READ_MAX_BYTES, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import {
  decodeHtmlEntities,
  extractReadableText,
  resolveWorkspacePath,
} from '../src/plugins/brain/native-tools';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

class SilentLlm implements LlmClient {
  async chat(_messages: LlmMessage[]): Promise<LlmChatResponse> {
    return { content: '一句话结论', toolCalls: [] };
  }
}

const contexts: Context[] = [];
const tmpRoots: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-native-'));
  tmpRoots.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

interface BuildOptions {
  executor?: boolean;
  fetchImpl?: typeof fetch;
}

async function buildCtx(options: BuildOptions = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  if (options.executor !== false) ctx.plugin(ExecutorService, { workspacesRoot: makeTmpDir() });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, {
    llm: new SilentLlm(),
    tavily: null,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const TOOL_CONTEXT = { taskId: 'task_native' };

/** 假 fetch：按 URL 返回预置响应。 */
function fakeFetch(routes: Record<string, () => Response>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const make = routes[url];
    if (!make) return new Response('not found', { status: 404 });
    return make();
  }) as typeof fetch;
}

const htmlResponse = (body: string): Response =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

describe('正文提取（extractReadableText / decodeHtmlEntities）', () => {
  it('剥 script/style/注释与标签，保留标题与正文，块级标签断行', () => {
    const html = `<!DOCTYPE html><html><head>
      <title> 示例页 &amp; 演示 </title>
      <style>body { color: red }</style>
      <script>console.log('不要出现')</script>
    </head><body>
      <!-- 注释也不要出现 -->
      <h1>大标题</h1>
      <p>第一段正文，包含 &lt;标签&gt; 转义。</p>
      <div>第二段。</div>
    </body></html>`;
    const { title, text } = extractReadableText(html);
    expect(title).toBe('示例页 & 演示');
    expect(text).toContain('大标题');
    expect(text).toContain('第一段正文，包含 <标签> 转义。');
    expect(text).toContain('第二段。');
    expect(text).not.toContain('console.log');
    expect(text).not.toContain('color: red');
    expect(text).not.toContain('注释也不要出现');
    // 块级标签断行：两段不在同一行
    expect(text.split('\n').some((line) => line.includes('第一段') && line.includes('第二段'))).toBe(false);
  });

  it('实体解码：命名 + 十进制 + 十六进制', () => {
    expect(decodeHtmlEntities('&amp;&lt;&gt;&quot;&apos;&nbsp;')).toBe('&<>"\' ');
    expect(decodeHtmlEntities('&#20320;&#x597d;')).toBe('你好');
    expect(decodeHtmlEntities('&unknown;')).toBe('&unknown;');
  });
});

describe('read_web', () => {
  it('三个原生工具都注册进大脑工具面', async () => {
    const ctx = await buildCtx();
    const names = ctx.brain.toolExecutor.definitions().map((d) => d.function.name);
    for (const expected of ['read_web', 'file_read', 'file_write']) {
      expect(names).toContain(expected);
    }
  });

  it('抓不到正文（要登录的站点）：回填里指路 open_path，而不是让用户复制粘贴', async () => {
    // 真机 10-14：用户说「打开飞书文档 <url>」，后台选了 read_web，飞书 wiki 要登录 → 没正文 →
    // 结论变成「你把文档内容复制发给我」，而 open_path 本来就能在用户自己的浏览器里打开它。
    const ctx = await buildCtx({
      fetchImpl: fakeFetch({
        // 飞书 wiki 这类 SPA：壳里没有正文，正文要登录后由脚本渲染
        'https://login.example/wiki': () => htmlResponse('<html><head></head><body><div id="app"></div></body></html>'),
      }),
    });
    const result = await ctx.brain.toolExecutor.execute(
      'read_web',
      JSON.stringify({ url: 'https://login.example/wiki' }),
      TOOL_CONTEXT,
    );
    expect(result.spoken).toContain('没有可提取的正文文本');
    expect(result.spoken).toContain('open_path');
    expect(result.spoken).toContain('不要让用户把网页内容复制粘贴过来');
  });

  it('读取 HTML 页面：返回标题与正文；非 2xx / 非文本类型 / 坏 URL 折叠回填', async () => {
    const ctx = await buildCtx({
      fetchImpl: fakeFetch({
        'https://ok.example/page': () =>
          htmlResponse('<html><head><title>文档中心</title></head><body><p>正文要点。</p></body></html>'),
        'https://err.example/500': () => new Response('boom', { status: 500 }),
        'https://bin.example/img': () =>
          new Response('xx', { status: 200, headers: { 'content-type': 'image/png' } }),
      }),
    });
    const exec = ctx.brain.toolExecutor;
    const ok = await exec.execute('read_web', JSON.stringify({ url: 'https://ok.example/page' }), TOOL_CONTEXT);
    expect(ok.spoken).toContain('文档中心');
    expect(ok.spoken).toContain('正文要点。');

    const err = await exec.execute('read_web', JSON.stringify({ url: 'https://err.example/500' }), TOOL_CONTEXT);
    expect(err.spoken).toContain('[工具失败] read_web：HTTP 500');

    const bin = await exec.execute('read_web', JSON.stringify({ url: 'https://bin.example/img' }), TOOL_CONTEXT);
    expect(bin.spoken).toContain('不支持的内容类型');

    const bad = await exec.execute('read_web', JSON.stringify({ url: 'ftp://x/y' }), TOOL_CONTEXT);
    expect(bad.spoken).toContain('[参数错误] read_web');

    const missing = await exec.execute('read_web', '{}', TOOL_CONTEXT);
    expect(missing.spoken).toContain('[参数错误] read_web');
  });

  it('超长正文：口播 ≤2048B 截断红线 + 完整文本落 memory_l2 工件', async () => {
    const longBody = '长文段落。'.repeat(1_000); // 15KB，远超回填上限
    const ctx = await buildCtx({
      fetchImpl: fakeFetch({
        'https://long.example/': () =>
          htmlResponse(`<html><head><title>长文</title></head><body><p>${longBody}</p></body></html>`),
      }),
    });
    const result = await ctx.brain.toolExecutor.execute(
      'read_web',
      JSON.stringify({ url: 'https://long.example/' }),
      TOOL_CONTEXT,
    );
    expect(Buffer.byteLength(result.spoken, 'utf8')).toBeLessThanOrEqual(2_048);
    expect(result.artifactRef).toBeDefined();
    const row = ctx.sqlite.db
      .prepare('SELECT kind, task_id, body FROM memory_l2 WHERE id = ?')
      .get(result.artifactRef) as { kind: string; task_id: string; body: string };
    expect(row.kind).toBe('artifact');
    expect(row.task_id).toBe(TOOL_CONTEXT.taskId);
    expect(row.body).toContain('长文段落。');
  });
});

describe('file_read / file_write（限任务工作区）', () => {
  it('resolveWorkspacePath：区内相对/绝对路径通过，.. 穿越与区外绝对路径拒绝', () => {
    const base = path.join(makeTmpDir(), 'ws');
    fs.mkdirSync(base, { recursive: true });
    expect(resolveWorkspacePath(base, 'a/b.txt')).toBe(path.join(base, 'a/b.txt'));
    expect(resolveWorkspacePath(base, '.')).toBe(base);
    expect(resolveWorkspacePath(base, path.join(base, 'in.txt'))).toBe(path.join(base, 'in.txt'));
    expect(resolveWorkspacePath(base, '../escape.txt')).toBeNull();
    expect(resolveWorkspacePath(base, 'a/../../escape.txt')).toBeNull();
    expect(resolveWorkspacePath(base, '/etc/passwd')).toBeNull();
  });

  it('write → read 往返；穿越路径折叠为 [参数错误]', async () => {
    const ctx = await buildCtx();
    const exec = ctx.brain.toolExecutor;
    const wrote = await exec.execute(
      'file_write',
      JSON.stringify({ path: 'notes/draft.md', content: '# 草稿\n正文内容' }),
      TOOL_CONTEXT,
    );
    expect(wrote.spoken).toContain('已写入 notes/draft.md');

    const read = await exec.execute('file_read', JSON.stringify({ path: 'notes/draft.md' }), TOOL_CONTEXT);
    expect(read.spoken).toContain('# 草稿');
    expect(read.spoken).toContain('正文内容');

    for (const [tool, args] of [
      ['file_write', { path: '../outside.txt', content: 'x' }],
      ['file_read', { path: '../../etc/hosts' }],
      ['file_read', { path: '/etc/hosts' }],
    ] as const) {
      const denied = await exec.execute(tool, JSON.stringify(args), TOOL_CONTEXT);
      expect(denied.spoken).toContain('路径越界');
    }

    const ghost = await exec.execute('file_read', JSON.stringify({ path: 'no/such.txt' }), TOOL_CONTEXT);
    expect(ghost.spoken).toContain('文件不存在');
  });

  it('符号链接逃逸（安全审查 P0-6）：经链接读 / 写 / 打开工作区外文件一律越界，外面的文件不被创建或改写', async () => {
    const ctx = await buildCtx();
    const exec = ctx.brain.toolExecutor;
    const workspaceDir = ctx.executor.workspaceDir(TOOL_CONTEXT.taskId);
    const outside = makeTmpDir();
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
    fs.symlinkSync(outside, path.join(workspaceDir, 'escape'));
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(workspaceDir, 'secret-link'));
    fs.symlinkSync(path.join(outside, 'planted.txt'), path.join(workspaceDir, 'dangling'));
    expect(resolveWorkspacePath(workspaceDir, 'escape/secret.txt')).toBeNull();
    expect(resolveWorkspacePath(workspaceDir, 'dangling')).toBeNull();
    for (const [tool, args] of [
      ['file_read', { path: 'secret-link' }],
      ['file_read', { path: 'escape/secret.txt' }],
      ['file_write', { path: 'escape/new.txt', content: 'pwned' }],
      ['file_write', { path: 'secret-link', content: 'pwned' }],
      ['file_write', { path: 'dangling', content: 'pwned' }],
    ] as const) {
      const denied = await exec.execute(tool, JSON.stringify(args), TOOL_CONTEXT);
      expect(denied.spoken, `${tool} ${args.path}`).toContain('路径越界');
      expect(denied.spoken).not.toContain('top secret');
    }
    expect(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('top secret');
    expect(fs.existsSync(path.join(outside, 'new.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'planted.txt'))).toBe(false);
    const { createOpenPathTool } = await import('../src/plugins/brain/native-tools');
    const calls: unknown[] = [];
    const open = createOpenPathTool(ctx, ((...args: unknown[]) => {
      calls.push(args);
      (args[3] as (error: Error | null) => void)(null);
      return null as never;
    }) as unknown as typeof import('node:child_process').execFile);
    expect((await open.execute({ target: 'secret-link' }, TOOL_CONTEXT)).spoken).toContain('[参数错误]');
    expect(calls).toHaveLength(0);
  });

  it('大文件：只读头部并注明截断，完整读取段落 memory_l2 工件', async () => {
    const ctx = await buildCtx();
    const exec = ctx.brain.toolExecutor;
    const big = 'x'.repeat(FILE_READ_MAX_BYTES + 1_000);
    await exec.execute('file_write', JSON.stringify({ path: 'big.txt', content: big }), TOOL_CONTEXT);
    const read = await exec.execute('file_read', JSON.stringify({ path: 'big.txt' }), TOOL_CONTEXT);
    expect(read.spoken).toContain(`仅读取前 ${FILE_READ_MAX_BYTES} 字节`);
    expect(read.artifactRef).toBeDefined();
    const row = ctx.sqlite.db
      .prepare('SELECT kind, body FROM memory_l2 WHERE id = ?')
      .get(read.artifactRef) as { kind: string; body: string };
    expect(row.kind).toBe('artifact');
    expect(row.body.length).toBe(FILE_READ_MAX_BYTES);
  });

  it('executor 缺席：文件工具折叠为"缺席"说明（不抛错）', async () => {
    const ctx = await buildCtx({ executor: false });
    const read = await ctx.brain.toolExecutor.execute('file_read', JSON.stringify({ path: 'a.txt' }), TOOL_CONTEXT);
    expect(read.spoken).toContain('执行器缺席');
    const write = await ctx.brain.toolExecutor.execute(
      'file_write',
      JSON.stringify({ path: 'a.txt', content: 'x' }),
      TOOL_CONTEXT,
    );
    expect(write.spoken).toContain('执行器缺席');
  });
});

describe('前台 search 工具的 url 源（executeTool 映射 read_web）', () => {
  it('source=url + query=网址 → read_web 读正文；非 http(s) 折叠为参数错误', async () => {
    const ctx = await buildCtx({
      fetchImpl: fakeFetch({
        'https://example.com/doc': () => htmlResponse('<title>接口文档</title><h1>说明</h1><p>正文内容在此。</p>'),
      }),
    });
    const result = await ctx.brain.executeTool('search', { source: 'url', query: 'https://example.com/doc' }, TOOL_CONTEXT);
    expect(result.spoken).toContain('已读取 https://example.com/doc');
    expect(result.spoken).toContain('正文内容在此');
    const bad = await ctx.brain.executeTool('search', { source: 'url', query: 'ftp://nope' }, TOOL_CONTEXT);
    expect(bad.spoken).toContain('[参数错误] read_web');
  });
});

describe('open_path（桌面默认应用打开）', () => {
  const fakeExec = (calls: string[][]): typeof import('node:child_process').execFile =>
    ((cmd: string, args: string[], _opts: unknown, cb: (error: Error | null) => void) => {
      calls.push([cmd, ...args]);
      cb(null);
      return null as never;
    }) as unknown as typeof import('node:child_process').execFile;

  it('http(s) 网址直接开；工作区相对路径解析后开；越界/不存在折叠为回填消息', async () => {
    const ctx = await buildCtx();
    const calls: string[][] = [];
    const { createOpenPathTool } = await import('../src/plugins/brain/native-tools');
    const tool = createOpenPathTool(ctx, fakeExec(calls));
    // 网址
    const url = await tool.execute({ target: 'https://example.com/report' }, TOOL_CONTEXT);
    expect(url.spoken).toContain('已在用户电脑的默认浏览器打开 https://example.com/report');
    // 工作区文件：先写后开
    await ctx.brain.toolExecutor.execute('file_write', JSON.stringify({ path: 'report.html', content: '<h1>ok</h1>' }), TOOL_CONTEXT);
    const opened = await tool.execute({ target: 'report.html' }, TOOL_CONTEXT);
    // .html 一律交给默认浏览器（file:// URL 形式；默认应用可能是编辑器——10-09「写好了但没在浏览器里打开」）
    expect(opened.spoken).toContain('已在用户电脑的默认浏览器打开 report.html');
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[1]).toMatch(/^file:\/\/.*report\.html$/);
    // 越界与不存在
    expect((await tool.execute({ target: '../../etc/hosts' }, TOOL_CONTEXT)).spoken).toContain('[参数错误]');
    expect((await tool.execute({ target: 'missing.html' }, TOOL_CONTEXT)).spoken).toContain('文件不存在');
  });

  it('Windows：rundll32 url.dll,FileProtocolHandler（%SystemRoot% 绝对路径），网址规整、文件转 file:/// URL、按关联程序开', async () => {
    const { createOpenPathTool, openerArgs, openerCommand } = await import('../src/plugins/brain/native-tools');
    expect(openerCommand('win32', { SystemRoot: 'D:\\Win' })).toBe('D:\\Win\\System32\\rundll32.exe');
    expect(openerCommand('darwin')).toBe('/usr/bin/open');
    expect(openerCommand('freebsd')).toBeNull();
    // 文件路径里的空格百分号编码（参数里不再有空格 / 引号）；网址里的 & 原样（不经 cmd）
    expect(openerArgs('/tmp/my dir/report.docx', false, 'win32')).toEqual(['url.dll,FileProtocolHandler', 'file:///tmp/my%20dir/report.docx']);
    expect(openerArgs('https://example.com/a b?x=1&y=2', true, 'win32')).toEqual(['url.dll,FileProtocolHandler', 'https://example.com/a%20b?x=1&y=2']);
    // macOS / Linux 不变
    expect(openerArgs('/tmp/r.html', false, 'darwin')).toEqual(['file:///tmp/r.html']);
    expect(openerArgs('/tmp/r.docx', false, 'linux')).toEqual(['/tmp/r.docx']);

    const ctx = await buildCtx();
    const calls: string[][] = [];
    const tool = createOpenPathTool(ctx, fakeExec(calls), 'win32');
    expect(tool.availability?.()).toMatchObject({ status: 'ok', detail: expect.stringContaining('rundll32') });
    expect((await tool.execute({ target: 'https://example.com/report' }, TOOL_CONTEXT)).spoken).toContain('已在用户电脑的默认浏览器打开');
    expect(calls[0]?.[0]).toMatch(/rundll32\.exe$/);
    expect(calls[0]?.slice(1)).toEqual(['url.dll,FileProtocolHandler', 'https://example.com/report']);
    await ctx.brain.toolExecutor.execute('file_write', JSON.stringify({ path: 'report.html', content: '<h1>ok</h1>' }), TOOL_CONTEXT);
    // Windows 上文件按扩展名关联的程序开（不保证是浏览器），回填如实说「默认应用」
    expect((await tool.execute({ target: 'report.html' }, TOOL_CONTEXT)).spoken).toContain('已在用户电脑的默认应用打开 report.html');
    expect(calls[1]?.[2]).toMatch(/^file:\/\/\/.*report\.html$/);
    // 不合法的网址：折叠成工具失败，不抛
    expect((await tool.execute({ target: 'https://' }, TOOL_CONTEXT)).spoken).toContain('[工具失败] open_path');
  });

  it('执行器缺席：工作区文件不可开（网址仍可）', async () => {
    const ctx = await buildCtx({ executor: false });
    const calls: string[][] = [];
    const { createOpenPathTool } = await import('../src/plugins/brain/native-tools');
    const tool = createOpenPathTool(ctx, fakeExec(calls));
    expect((await tool.execute({ target: 'a.html' }, TOOL_CONTEXT)).spoken).toContain('[执行器缺席]');
    expect((await tool.execute({ target: 'http://localhost:1' }, TOOL_CONTEXT)).spoken).toContain('已在用户电脑的默认浏览器打开');
  });
});
