/**
 * 内容块的 brain 工具面 —— 「后台侧规则」里"后台识别到需输出大段代码/文件编辑/超长内容时准备卡片"的那一环。
 *
 * 两个工具，分工刻意不同：
 *
 * - `publish_content_block`：**模型主动**登记。模型自己知道"我这段是给用户看的代码/补丁/长文"，
 *   主动登记比服务端事后猜准得多（标题、语言、来源文件这些信息只有模型有）。
 *   返回的编号进回填文本，前台据此展示。
 * - 服务端**自动兜底**：模型忘了登记时，由 center-tools 在工具结果超阈值处补一刀
 *   （见 `maybeAutoPublishContentBlock`）——只兜底"大段"这一类显而易见的场景，
 *   不试图猜语义。两层合起来保证"该有卡的不会没有，不该有的不会乱出"。
 *
 * 与 show_card 的关系：show_card 的六型轻卡片契约与工具定义一个字不动；
 * 本文件是**新增**的独立工具面（doc §迭代基本原则）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import { z } from 'zod';
import {
  CONTENT_BLOCK_KINDS,
  CONTENT_BLOCK_LANGUAGES,
  type ContentBlockLanguage,
  type ContentBlockSpec,
} from '@cpmo/protocol';
import { CONTENT_AUTO_BLOCK_MIN_BYTES, CONTENT_BLOCK_AUTO_SHOW_CONFIG, CONTENT_BLOCK_MAX_BYTES } from '../../constants';
import { inferLanguageFromPath } from '../../services/content-blocks';
import type { BrainTool, BrainToolContext } from './tools';

/** publish_content_block 入参（严格：模型只能填这些字段）。 */
const publishArgsSchema = z.object({
  kind: z.enum(CONTENT_BLOCK_KINDS),
  title: z.string().min(1),
  body: z.string().min(1),
  language: z.enum(CONTENT_BLOCK_LANGUAGES).optional(),
  file_path: z.string().optional(),
  subtitle: z.string().optional(),
});

/** 自动兜底触发门槛：代码/补丁类工具结果超过此字节数即登记（不发散猜测，只认"大"）。 */
export function shouldAutoPublishForTool(name: string, content: string): boolean {
  if (Buffer.byteLength(content, 'utf8') < CONTENT_AUTO_BLOCK_MIN_BYTES) return false;
  return AUTO_PUBLISH_TOOL_NAMES.has(name);
}

/**
 * 会自动兜底登记的工具白名单 —— 只列「产出物天然是给用户看的正文」的工具。
 * 刻意不含 read_web/search_memory 这类"给模型看的资料"：它们是推理素材，
 * 被登记成大段卡片只会污染用户界面。
 */
const AUTO_PUBLISH_TOOL_NAMES = new Set(['file_write', 'file_read', 'run_agent', 'shell']);

/**
 * 自动兜底登记（brain ReAct 工具结果处调用）。
 * 命中返回块（调用方把编号附进回填文本），不命中返回 null。
 *
 * ⚠ 传进来的 `content` 必须是**原文**，不能是 result.spoken——后者已被
 * TOOL_RESULT_MAX_BYTES 截断，登记进去的卡片会缺尾。工具结果里没有全文时
 * （file_write 的结论只有一行摘要），调用方要自己回读文件（见 collectContentBlocks）。
 *
 * 旁路纪律：登记失败静默——兜底是锦上添花，绝不打断 ReAct。
 */
export function maybeAutoPublishContentBlock(
  ctx: Context,
  toolName: string,
  content: string,
  context: BrainToolContext,
  extra?: { filePath?: string; language?: ContentBlockLanguage; title?: string },
): ContentBlockSpec | null {
  try {
    if (!shouldAutoPublishForTool(toolName, content)) return null;
    const filePath = extra?.filePath;
    return ctx.contentBlocks.register({
      kind: 'code',
      title: extra?.title ?? (filePath !== undefined ? `文件内容：${filePath}` : `${toolName} 输出`),
      subtitle: `来自 ${toolName}`,
      body: content,
      language: extra?.language ?? inferLanguageFromPath(filePath),
      filePath: filePath ?? null,
      sessionId: context.sessionId ?? null,
      taskId: context.taskId,
      source: 'background',
    });
  } catch {
    return null;
  }
}

/** 工具结果里没有可登记全文时，回读工作区文件取原文（file_write 场景）。 */
export function readWorkspaceBody(ctx: Context, taskId: string, filePath: string): string | null {
  try {
    if (ctx.executor === undefined) return null;
    const workspaceDir = ctx.executor.workspaceDir(taskId);
    const resolved = path.resolve(workspaceDir, filePath);
    // 越界保护：必须仍在工作区内（与 file_read/file_write 同口径）
    if (!resolved.startsWith(workspaceDir + path.sep) && resolved !== workspaceDir) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size > CONTENT_BLOCK_MAX_BYTES * 2) return null;
    return fs.readFileSync(resolved, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 内容卡片会不会随结论自动展示（interaction.contentBlockAutoShow，默认开）。
 * 配置中心缺席（精简装配 / 单测）按默认开算；读失败也按开——措辞只影响模型怎么说，不影响登记。
 */
export function resolveContentBlockAutoShow(ctx: Context): boolean {
  try {
    const service = (ctx as { configCenter?: { get?: <T>(namespace: string, key: string, fallback: T) => T } }).configCenter;
    return service?.get?.<boolean>(CONTENT_BLOCK_AUTO_SHOW_CONFIG.namespace, CONTENT_BLOCK_AUTO_SHOW_CONFIG.key, true) !== false;
  } catch {
    return true;
  }
}

/** 登记工具：模型主动把一段内容登记成可展示的存储块。 */
export function createPublishContentBlockTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'publish_content_block',
        description:
          '把一段大段内容（代码、文件改动补丁、长文）登记成给用户看的展示卡片，返回块编号。' +
          '当你要在结论里给出超过十几行的代码、文件改动或长文时，先用它登记，再在结论里用一句话说明并附上编号；' +
          '前台会把卡片展示给用户，不需要你口播正文。短内容（几行以内）不要用，直接写在结论里。' +
          '要给用户扫的二维码时，不要照抄终端里的二维码字符画（工具输出常被截断，抄出来的码扫不了）：' +
          '在正文里写一个 ```qr 代码块，里面只放要编码的内容（比如授权链接），界面会生成可扫的二维码；链接写完整网址，界面上可以直接点开。',
        parameters: {
          type: 'object',
          properties: {
            kind: { type: 'string', enum: [...CONTENT_BLOCK_KINDS], description: 'code=代码 / diff=文件改动补丁 / markdown=长文。' },
            title: { type: 'string', description: '卡片标题（一句话说明这段内容是什么）。' },
            body: { type: 'string', description: '完整正文；代码给源码原文，diff 给统一格式补丁。' },
            language: { type: 'string', enum: [...CONTENT_BLOCK_LANGUAGES], description: '语言标注；不确定可省略。' },
            file_path: { type: 'string', description: '内容所属文件（工作区相对路径）；没有就省略。' },
            subtitle: { type: 'string', description: '副标题（来源说明）；可省略。' },
          },
          required: ['kind', 'title', 'body'],
        },
      },
    },
    availability() {
      return ctx.contentBlocks === undefined
        ? { status: 'unavailable' as const, detail: '内容块存储未装配（content-block service 缺席）' }
        : { status: 'ok' as const, detail: '内容块存储（大段代码/文件编辑/长文 → 带编号展示卡）' };
    },
    async execute(rawArgs, context) {
      const parsed = publishArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] publish_content_block：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      // 存储缺席（精简上下文/降级）时折叠为可回填消息——绝不抛错打断 ReAct
      if (ctx.contentBlocks === undefined) {
        return { spoken: '[内容块登记失败] 存储不可用，请直接把结论写给用户。' };
      }
      const block = ctx.contentBlocks.register({
        kind: parsed.data.kind,
        title: parsed.data.title,
        subtitle: parsed.data.subtitle ?? null,
        body: parsed.data.body,
        ...(parsed.data.language !== undefined ? { language: parsed.data.language } : {}),
        filePath: parsed.data.file_path ?? null,
        sessionId: context.sessionId ?? null,
        taskId: context.taskId,
        source: 'background',
      });
      if (block === null) return { spoken: '[内容块登记失败] 存储不可用，请直接把结论写给用户。' };
      // 措辞跟着展示方式走：自动展示时结论可以说「详细内容在屏幕上」；交给前台决定时别把话说满（10-10 反馈：说了在屏幕上但屏幕上没有）
      const shown = resolveContentBlockAutoShow(ctx)
        ? '任务结束时它会自动展示在屏幕上，结论里可以说"详细内容在屏幕上"；不要口播正文。'
        : '是否展示由前台决定：结论里说"需要的话可以展示给你"，不要说"已经在屏幕上"；不要口播正文。';
      return {
        contentBlockId: block.blockId,
        spoken:
          `已备好内容卡片 [${block.blockId}]：${block.title}（${block.lineCount} 行` +
          `${block.truncated ? '，内容超上限已截断' : ''}）。${shown}`,
      };
    },
  };
}
