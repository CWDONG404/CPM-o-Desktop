/**
 * 大脑原生工具 —— read_web / file_read / file_write（center-tools.ts 同模式）。
 *
 * - read_web(url)：fetch + 简易正文提取（自实现：剥 script/style/注释/标签，
 *   保留标题与正文文本；零新依赖）。超长正文截断，完整提取文本落
 *   memory_l2 kind='artifact' 供卡片引用；
 * - file_read(path) / file_write(path, content)：**限任务工作区**
 *   （data/workspaces/<task_id>/ 内，path.resolve 后前缀校验防穿越 + 真实路径校验防符号链接逃逸，
 *   复用 executor.workspaceDir 的工作区语义）；
 * - 口播截断红线（≤2048B truncateUtf8）由 BrainToolExecutor.execute 统一施加；
 *   本文件内错误一律折叠为 [参数错误]/[工具失败]/[缺席] 回填消息，不打断 ReAct。
 *
 * 浏览器操作（点击/滚动/截图）刻意不做：重依赖（playwright/CDP），
 * 留给 MCP（oxylabs 等 server）或未来 computer-use 驱动档位。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import type { Context } from 'cordis';
import { z } from 'zod';
import { TOOL_RESULT_MAX_BYTES } from '@cpmo/protocol';
import { FILE_READ_MAX_BYTES, FILE_WRITE_MAX_BYTES, READ_WEB_TEXT_MAX_BYTES } from '../../constants';
import { truncateUtf8 } from '../../services/executor';
import { insideDir } from '../agent-runner/path-safety';
import { resolveReadWebTimeoutMs } from './tool-config';
import { isTimeoutError, binaryInPath, type BrainTool, type BrainToolResult } from './tools';

// ─── 简易正文提取（自实现，零依赖） ──────────────────────────

/** 常见命名实体（数字实体走通用解码）。 */
const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** HTML 实体解码（命名常用集 + 十进制/十六进制数字实体）。 */
export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return HTML_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

export interface ReadableText {
  /** <title> 文本（无则空串）。 */
  title: string;
  /** 正文纯文本（块级标签断行、空白收敛）。 */
  text: string;
}

/**
 * 简易正文提取：剥 script/style/noscript/注释 → 块级标签换行 → 剥全部标签 →
 * 实体解码 → 空白收敛。不追求 readability 级效果，够大脑读结论即可。
 */
export function extractReadableText(html: string): ReadableText {
  const title = decodeHtmlEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const text = decodeHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<(?:br|hr)\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|tr|section|article|blockquote|h[1-6]|table|ul|ol|pre)>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .split('\n')
    .map((line) => line.replace(/[ \t ]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
  return { title, text };
}

/** 完整产出超回填上限时落工件（memory_l2 kind='artifact'；memory 缺席则只截断）。 */
function archiveArtifact(
  ctx: Context,
  taskId: string,
  title: string,
  body: string,
): string | undefined {
  if (!ctx.memory || Buffer.byteLength(body, 'utf8') <= TOOL_RESULT_MAX_BYTES) return undefined;
  const item = ctx.memory.l2Append({ taskId, kind: 'artifact', title: title.slice(0, 80), body });
  return item.id;
}

// ─── read_web ────────────────────────────────────────────────

const readWebArgsSchema = z.object({
  url: z.string().url(),
});

/** fetchImpl 可注入（测试）；缺省用全局 fetch。 */
export function createReadWebTool(ctx: Context, fetchImpl: typeof fetch = fetch): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'read_web',
        description:
          '读取一个网页并提取正文纯文本（标题+正文；超长截断，完整文本落工件可引用）。' +
          '适合读文档/文章/接口说明；需要搜索先用 web_search 拿 URL。' +
          '**用户要的是「打开 / 在浏览器里打开 / 给我看」时不要用它**——那是 open_path（在用户自己的浏览器里开），' +
          '要登录才能看的站点（飞书 / 内网后台等）这里也抓不到正文，照样用 open_path 交给用户的浏览器。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '要读取的 http/https 网址' },
          },
          required: ['url'],
        },
      },
    },
    availability() {
      return { status: 'ok', detail: '内建 fetch + 正文提取（零依赖）' };
    },
    async execute(rawArgs, context) {
      const parsed = readWebArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] read_web：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const { url } = parsed.data;
      if (!/^https?:\/\//i.test(url)) {
        return { spoken: `[参数错误] read_web：仅支持 http/https 协议（收到 ${url.slice(0, 40)}）` };
      }
      // 超时按次现取（brain-tools.readWebTimeoutMs 热生效；默认常量兜底）
      const timeoutMs = resolveReadWebTimeoutMs(ctx.configCenter);
      let response: Response;
      let raw: string;
      try {
        // 超时与调用方取消信号合流：任务停止 / 前台放弃时连接与读取立即中断
        const timeout = AbortSignal.timeout(timeoutMs);
        response = await fetchImpl(url, {
          headers: { Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5' },
          signal: context.signal !== undefined ? AbortSignal.any([timeout, context.signal]) : timeout,
        });
        raw = await response.text();
      } catch (error) {
        if (context.signal?.aborted === true) throw error; // 取消不是失败：交给执行器折叠为 [已取消]
        if (isTimeoutError(error)) {
          return { spoken: `[工具失败] read_web：请求超时（${Math.round(timeoutMs / 1000)}s，brain-tools.readWebTimeoutMs 可调）：${url}` };
        }
        return { spoken: `[工具失败] read_web：${String(error instanceof Error ? error.message : error).slice(0, 200)}` };
      }
      if (!response.ok) {
        return { spoken: `[工具失败] read_web：HTTP ${response.status}（${url}）` };
      }
      const contentType = response.headers.get('content-type') ?? '';
      const isHtml = /html|xhtml/i.test(contentType) || contentType === '';
      const isText = /^text\/|json|xml|javascript/i.test(contentType);
      if (!isHtml && !isText) {
        return { spoken: `[工具失败] read_web：不支持的内容类型（${contentType.split(';')[0]}），仅支持 HTML/文本` };
      }
      const { title, text } = isHtml ? extractReadableText(raw) : { title: '', text: raw };
      const bounded = truncateUtf8(text, READ_WEB_TEXT_MAX_BYTES);
      if (bounded.trim() === '') {
        return {
          spoken:
            `已读取 ${url}，但页面没有可提取的正文文本${title !== '' ? `（标题：${title}）` : ''}。` +
            '（常见于需要登录的站点，如飞书文档 / 内网后台。如果用户本来就是让你「打开」它，改用 open_path 在他自己的浏览器里打开；' +
            '不要让用户把网页内容复制粘贴过来。）',
        };
      }
      const full = `${title !== '' ? `标题：${title}\n` : ''}${bounded}`;
      const artifactRef = archiveArtifact(ctx, context.taskId, `网页正文：${title !== '' ? title : url}`, full);
      const result: BrainToolResult = { spoken: `已读取 ${url}\n${full}` };
      return artifactRef !== undefined ? { ...result, artifactRef } : result;
    },
  };
}

// ─── file_read / file_write（限任务工作区） ──────────────────

/**
 * 工作区内路径解析（越界返回 null）：path.resolve 后前缀校验防 `..` 穿越，**且**真实路径（跟随符号链接，不存在的尾段按最近的
 * 已存在祖先解析）也必须在工作区的真实路径之内——工作区里一个指向外面的链接不能把读 / 写 / 打开带出去。
 */
export function resolveWorkspacePath(workspaceDir: string, relPath: string): string | null {
  const target = path.resolve(workspaceDir, relPath);
  if (target !== workspaceDir && !target.startsWith(workspaceDir + path.sep)) return null;
  return insideDir(target, workspaceDir) ? target : null;
}

const fileReadArgsSchema = z.object({
  path: z.string().min(1),
});

export function createFileReadTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'file_read',
        description:
          '读取任务工作区内的一个文件（相对工作区路径；大文件只读头部并注明）。' +
          '工作区即 shell/file_write 共用的 data/workspaces/<task_id>/。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '工作区内相对路径（如 notes/draft.md）' },
          },
          required: ['path'],
        },
      },
    },
    availability() {
      return ctx.executor
        ? { status: 'ok', detail: '任务工作区（data/workspaces/<task_id>/）' }
        : { status: 'unavailable', detail: '执行器缺席（executor service 未装配，无工作区）' };
    },
    async execute(rawArgs, context) {
      if (!ctx.executor) return { spoken: '[执行器缺席] executor service 未装配，无工作区可读。' };
      const parsed = fileReadArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] file_read：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const workspaceDir = ctx.executor.workspaceDir(context.taskId);
      const target = resolveWorkspacePath(workspaceDir, parsed.data.path);
      if (target === null) {
        return { spoken: `[参数错误] file_read：路径越界——仅允许任务工作区（data/workspaces/<task_id>/）内` };
      }
      const rel = path.relative(workspaceDir, target) || '.';
      let stat: fs.Stats;
      try {
        stat = fs.statSync(target);
      } catch {
        return { spoken: `[工具失败] file_read：文件不存在：${rel}` };
      }
      if (!stat.isFile()) {
        return { spoken: `[工具失败] file_read：不是文件（${rel}）——目录列举用 shell 的 ls` };
      }
      const truncated = stat.size > FILE_READ_MAX_BYTES;
      let content: string;
      try {
        if (truncated) {
          const fd = fs.openSync(target, 'r');
          try {
            const buf = Buffer.alloc(FILE_READ_MAX_BYTES);
            const bytes = fs.readSync(fd, buf, 0, FILE_READ_MAX_BYTES, 0);
            content = buf.subarray(0, bytes).toString('utf8');
          } finally {
            fs.closeSync(fd);
          }
        } else {
          content = fs.readFileSync(target, 'utf8');
        }
      } catch (error) {
        return { spoken: `[工具失败] file_read：${String(error instanceof Error ? error.message : error).slice(0, 200)}` };
      }
      const head = `文件 ${rel}（${stat.size} 字节${truncated ? `，仅读取前 ${FILE_READ_MAX_BYTES} 字节` : ''}）：`;
      const artifactRef = archiveArtifact(ctx, context.taskId, `文件内容：${rel}`, content);
      const result: BrainToolResult = { spoken: `${head}\n${content}` };
      return artifactRef !== undefined ? { ...result, artifactRef } : result;
    },
  };
}

const fileWriteArgsSchema = z.object({
  path: z.string().min(1),
  content: z.string(),
});

export function createFileWriteTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'file_write',
        description:
          '把文本内容写入任务工作区内的一个文件（相对工作区路径；父目录自动创建，已存在则覆盖）。' +
          '与 shell/file_read 共用 data/workspaces/<task_id>/。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '工作区内相对路径（如 report/summary.md）' },
            content: { type: 'string', description: '要写入的文本内容' },
          },
          required: ['path', 'content'],
        },
      },
    },
    availability() {
      return ctx.executor
        ? { status: 'ok', detail: '任务工作区（data/workspaces/<task_id>/）' }
        : { status: 'unavailable', detail: '执行器缺席（executor service 未装配，无工作区）' };
    },
    async execute(rawArgs, context) {
      if (!ctx.executor) return { spoken: '[执行器缺席] executor service 未装配，无工作区可写。' };
      const parsed = fileWriteArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] file_write：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const bytes = Buffer.byteLength(parsed.data.content, 'utf8');
      if (bytes > FILE_WRITE_MAX_BYTES) {
        return { spoken: `[参数错误] file_write：内容过大（${bytes} 字节 > 上限 ${FILE_WRITE_MAX_BYTES}）——拆分写入` };
      }
      const workspaceDir = ctx.executor.workspaceDir(context.taskId);
      const target = resolveWorkspacePath(workspaceDir, parsed.data.path);
      if (target === null) {
        return { spoken: `[参数错误] file_write：路径越界——仅允许任务工作区（data/workspaces/<task_id>/）内` };
      }
      const rel = path.relative(workspaceDir, target);
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, parsed.data.content, 'utf8');
      } catch (error) {
        return { spoken: `[工具失败] file_write：${String(error instanceof Error ? error.message : error).slice(0, 200)}` };
      }
      return { spoken: `已写入 ${rel}（${bytes} 字节）。` };
    },
  };
}

// ─── open_path（用户桌面默认应用打开——写完 HTML 直接帮用户打开的那步） ───

const openPathArgsSchema = z.object({
  target: z.string().min(1),
});

/** Windows 的「默认程序打开」入口：ShellExecute 的 URL / 文件协议处理器（不经 cmd，参数里的 & 之类不会被当成命令分隔）。 */
const WINDOWS_OPEN_HANDLER = 'url.dll,FileProtocolHandler';

/**
 * 桌面「默认应用打开」命令（darwin=open / linux=xdg-open / win32=rundll32 url.dll,FileProtocolHandler；无头环境 null）。
 * Windows 走 %SystemRoot%\System32\rundll32.exe 绝对路径（不经 PATH）。
 */
export function openerCommand(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | null {
  if (platform === 'darwin') return '/usr/bin/open';
  if (platform === 'linux' && binaryInPath('xdg-open', platform)) return 'xdg-open';
  if (platform === 'win32') return path.win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'rundll32.exe');
  return null;
}

/** 网页类文件：默认应用可能是编辑器（.html 常关联到 VS Code / 文本编辑），这些一律交给默认浏览器开。 */
const BROWSER_EXTENSIONS = new Set(['.html', '.htm', '.svg', '.xhtml']);

/**
 * 打开命令的参数：macOS 上网页类文件用 `open -a <默认浏览器>` 不可靠（要查 LaunchServices），改用 file:// URL 形式——
 * `open <file-url>` 按 URL scheme 交给默认浏览器；其它文件照旧按默认应用。Linux xdg-open 对 file:// URL 同理。
 * Windows：rundll32 url.dll,FileProtocolHandler <URL>——网址规整成 URL.href、文件一律转成 file:/// URL（百分号编码，
 * 参数里不再有空格 / 引号，不受命令行引号规则影响）；文件按扩展名关联的程序打开（.html 通常是默认浏览器，
 * 但关联到编辑器时就是编辑器——Windows 没有 macOS 那样按 URL scheme 强制交给浏览器的入口）。
 * 网址不合法时抛错（调用方折叠成工具失败）。
 */
export function openerArgs(target: string, isUrl: boolean, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return [WINDOWS_OPEN_HANDLER, isUrl ? new URL(target).href : pathToFileURL(target).href];
  if (isUrl) return [target];
  const ext = path.extname(target).toLowerCase();
  if (BROWSER_EXTENSIONS.has(ext)) return [`file://${target}`];
  return [target];
}

/** 打开方式说明（工具管理页可用性 detail）。 */
const OPENER_LABELS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'open', linux: 'xdg-open', win32: 'rundll32 url.dll' };

/**
 * open_path：在用户桌面用默认应用打开 http(s) 网址或任务工作区内文件。
 * 范围刻意收窄：URL + 工作区相对路径（file_write 的产物），**不开任意绝对路径**——
 * 要开工作区外的东西走 shell（有授权门）。无头/沙盒部署 availability=unavailable。
 */
export function createOpenPathTool(ctx: Context, execImpl: typeof execFile = execFile, platform: NodeJS.Platform = process.platform): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'open_path',
        description:
          '在用户电脑上打开目标：http(s) 网址（默认浏览器）或任务工作区内的文件' +
          '（如刚用 file_write 写好的 report.html——写完即可 open_path 直接给用户打开看；.html/.svg 一律在默认浏览器里开，其它文件用默认应用）。' +
          '用户要「打开 / 展示 / 给我看」时必须真的调用它；只有它返回「已打开」才能在结论里说打开了。',
        parameters: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'http(s) 网址，或工作区内相对路径（如 report.html）' },
          },
          required: ['target'],
        },
      },
    },
    availability() {
      if (openerCommand(platform) === null) return { status: 'unavailable', detail: '无桌面打开命令（无头/沙盒环境）' };
      return { status: 'ok', detail: `${OPENER_LABELS[platform] ?? platform} · 网址或任务工作区文件` };
    },
    async execute(rawArgs, context) {
      const opener = openerCommand(platform);
      if (opener === null) return { spoken: '[工具失败] open_path：本环境没有桌面（无头/沙盒），无法打开文件或网页。' };
      const parsed = openPathArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] open_path：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const target = parsed.data.target.trim();
      let openTarget: string;
      let shown: string;
      const isUrl = /^https?:\/\//i.test(target);
      if (isUrl) {
        openTarget = target;
        shown = target;
      } else {
        if (!ctx.executor) return { spoken: '[执行器缺席] executor service 未装配，无工作区文件可开（网址仍可开）。' };
        const workspaceDir = ctx.executor.workspaceDir(context.taskId);
        const resolved = resolveWorkspacePath(workspaceDir, target);
        if (resolved === null) {
          return { spoken: '[参数错误] open_path：只能打开 http(s) 网址或任务工作区内文件（工作区外的用 shell 打开，会先请求授权）。' };
        }
        if (!fs.existsSync(resolved)) {
          return { spoken: `[工具失败] open_path：文件不存在：${path.relative(workspaceDir, resolved)}（先 file_write 再打开）` };
        }
        openTarget = resolved;
        shown = path.relative(workspaceDir, resolved);
      }
      let viaBrowser = isUrl;
      try {
        const args = openerArgs(openTarget, isUrl, platform);
        // macOS / Linux 上网页类文件改成了 file:// URL（交给默认浏览器）；Windows 文件一律按关联程序开
        viaBrowser = isUrl || (platform !== 'win32' && args[args.length - 1] !== openTarget);
        await new Promise<void>((resolve, reject) => {
          execImpl(opener, args, { timeout: 10_000, windowsHide: true }, (error) => (error ? reject(error) : resolve()));
        });
      } catch (error) {
        return { spoken: `[工具失败] open_path：${String(error instanceof Error ? error.message : error).slice(0, 200)}` };
      }
      return { spoken: viaBrowser ? `已在用户电脑的默认浏览器打开 ${shown}。` : `已在用户电脑的默认应用打开 ${shown}。` };
    },
  };
}

/** 一次装配全部原生工具（brain 构造时调用；fetchImpl 供测试注入）。 */
export function createNativeTools(ctx: Context, fetchImpl?: typeof fetch): BrainTool[] {
  return [
    createReadWebTool(ctx, fetchImpl ?? fetch),
    createFileReadTool(ctx),
    createFileWriteTool(ctx),
    createOpenPathTool(ctx),
  ];
}
