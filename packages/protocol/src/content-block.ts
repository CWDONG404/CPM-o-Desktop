/**
 * 内容块（content block）契约 —— 大段代码 / 文件编辑 / 超长文本的「存储块 + 展示卡」。
 *
 * 与 card.ts 的关系：**完全独立**。show_card 的六型卡片契约一个字都不动，
 * 这里另起一套类型与归一化函数，两条通路各走各的帧、各落各的表，
 * 互不影响（doc §迭代基本原则：不改动原有收 card 逻辑）。
 *
 * 为什么另起一套而不是给 CardSpec 加一个 type：card.ts 的 `safeCardSchema` 是
 * strict 的（`additionalProperties: false` + `exactKeys` 双侧对照），
 * 往里塞新 type 会同时改动前后台两侧的既有归一化路径——正是文档禁止的。
 *
 * 链路（对应飞书流程图「后台生成 Card 与绑定编号」→「前台接收返回信息」→「前台匹配并自主展示」）：
 *
 *   1. 后台 ReAct 工具产出大段内容 → 服务端登记 `blk_<n>` 存储块（落 content_blocks 表），
 *      绑定该次 delegate_task 的 tool_call_id；
 *   2. 块元信息（+ 该 delegate_task 的 tool_call_id）随 delegate_task 的 tool_result 文本
 *      回填前台（唯一合法挂钩，见 architecture §14.8）；
 *   3. 前台模型决定展示 → 调 `show_card`、顶层 `tool_call_id` 填那次 delegate_task 的调用 id
 *      （展示入口 2026-09-16 起统一并入 show_card，取代原独立 `show_content_block` 工具；默认关）；
 *   4. bridge 按 tool_call_id `listByToolCall` 取块 → 推 `content.block` 下行帧 → 浏览器渲染富卡；
 *   5. 界面点「插入代码 / 打开文件」等动作走 `content.block.action` 上行帧。
 */
import { z } from 'zod';

/** 内容块形态（飞书文档要求覆盖的三类）。 */
export const CONTENT_BLOCK_KINDS = ['code', 'diff', 'markdown'] as const;
export type ContentBlockKind = (typeof CONTENT_BLOCK_KINDS)[number];

/** 代码块支持的语言标注（渲染端做高亮与文件名推断；未知语言一律 plain）。 */
export const CONTENT_BLOCK_LANGUAGES = [
  'plain',
  'python',
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'json',
  'yaml',
  'toml',
  'bash',
  'shell',
  'sql',
  'html',
  'css',
  'go',
  'rust',
  'java',
  'kotlin',
  'swift',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'lua',
  'r',
  'markdown',
  'diff',
] as const;
export type ContentBlockLanguage = (typeof CONTENT_BLOCK_LANGUAGES)[number];

/** diff 的单个 hunk（增删行各成一组，渲染端按序拼）。 */
export interface DiffHunk {
  /** 头部定位串，如 `@@ -12,7 +12,9 @@`；无则 null。 */
  header: string | null;
  /** 上下文/删除/新增行（原文含前缀 ` ` / `-` / `+`）。 */
  lines: string[];
}

export interface ContentBlockBase {
  /** 存储块编号（blk_<n>），与产出它的工具调用一一绑定。 */
  blockId: string;
  /** 卡片标题。 */
  title: string;
  /** 卡片副标题（来源/工具名/一句话摘要）；无则 null。 */
  subtitle: string | null;
  /** 语言标注（code/diff 有意义；markdown 恒 plain）。 */
  language: ContentBlockLanguage;
  /** 正文（code=源码 / diff=原始补丁文本 / markdown=正文）；渲染主内容。 */
  body: string;
  /** 内容行数（渲染端决定是否折叠、是否给「展开全文」）。 */
  lineCount: number;
  /** 正文总字符数。 */
  charCount: number;
  /** 是否被截断（超上限时只存头部，尾部丢弃）。 */
  truncated: boolean;
}

export interface CodeBlock extends ContentBlockBase {
  kind: 'code';
  /** 代码来源文件（工作区相对路径）；无则 null。 */
  filePath: string | null;
}

export interface DiffBlock extends ContentBlockBase {
  kind: 'diff';
  /** 被改动的文件（工作区相对路径）；无则 null（模型给的是裸补丁）。 */
  filePath: string | null;
  /** 解析后的 hunk 列表；解析失败为空数组（body 仍可原样展示）。 */
  hunks: DiffHunk[];
  /** 增/删行数（从 hunks 统计）。 */
  addedLines: number;
  removedLines: number;
}

export interface MarkdownBlock extends ContentBlockBase {
  kind: 'markdown';
}

export type ContentBlockSpec = CodeBlock | DiffBlock | MarkdownBlock;

/** 渲染端消费用的宽松别名（与 card.ts 的 CardSpecLike 同模式）。 */
export type ContentBlockLike = ContentBlockSpec;

/** 内容块来源面（谁产出的：后台 ReAct 工具 / 前台工具 / 应用侧 API）。 */
export const CONTENT_BLOCK_SOURCES = ['background', 'frontend', 'api'] as const;
export type ContentBlockSource = (typeof CONTENT_BLOCK_SOURCES)[number];

/**
 * 存储块（落 content_blocks 表那一行）：展示卡 + 绑定关系 + 归属。
 * 与 ContentBlockSpec 的区别是后者只描述「怎么画」，这里是「这块从哪来、绑谁」。
 */
export interface ContentBlockRecord {
  blockId: string;
  /** 块序号（blk_<n> 的 n；全库单调递增，人读与对账用）。 */
  seq: number;
  block: ContentBlockSpec;
  /** 绑定的前台 tool_call_id（回填挂钩；缺省=不挂任何前台调用，仅落库）。 */
  toolCallId: string | null;
  /** 归属会话（core 会话号）。 */
  sessionId: string | null;
  /** 归属委派任务。 */
  taskId: string | null;
  source: ContentBlockSource;
  createdAt: number;
}

// ─── 协议层归一化（照 card.ts 的 coerceCard 纪律：严格校验，坏数据回 null 绝不抛错） ───

const kindSchema = z.enum(CONTENT_BLOCK_KINDS);
const languageSchema = z.enum(CONTENT_BLOCK_LANGUAGES);

const diffHunkSchema = z
  .object({
    header: z.string().nullable(),
    lines: z.array(z.string()),
  })
  .strict();

const baseShape = {
  blockId: z.string().min(1),
  title: z.string(),
  subtitle: z.string().nullable(),
  language: languageSchema,
  body: z.string(),
  lineCount: z.number().int().nonnegative(),
  charCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
};

const codeBlockSchema = z
  .object({
    ...baseShape,
    kind: z.literal('code'),
    filePath: z.string().nullable(),
  })
  .strict();

const diffBlockSchema = z
  .object({
    ...baseShape,
    kind: z.literal('diff'),
    filePath: z.string().nullable(),
    hunks: z.array(diffHunkSchema),
    addedLines: z.number().int().nonnegative(),
    removedLines: z.number().int().nonnegative(),
  })
  .strict();

const markdownBlockSchema = z
  .object({
    ...baseShape,
    kind: z.literal('markdown'),
  })
  .strict();

export const contentBlockSchema: z.ZodType<ContentBlockSpec> = z.union([
  codeBlockSchema,
  diffBlockSchema,
  markdownBlockSchema,
]);

export function coerceContentBlock(raw: unknown): ContentBlockSpec | null {
  const parsed = contentBlockSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** 从正文统计行数（末尾换行不额外计一行）。 */
export function countContentLines(body: string): number {
  if (body === '') return 0;
  const normalized = body.endsWith('\n') ? body.slice(0, -1) : body;
  return normalized.split('\n').length;
}

/**
 * 从裸补丁文本解析 hunk（`@@ … @@` 分节；每行按其前缀归类）。
 * 解析不出来时返回空结构——渲染端退回原样展示 body，绝不因解析失败丢内容。
 */
export function parseDiffHunks(patch: string): { hunks: DiffHunk[]; added: number; removed: number } {
  const lines = patch.split('\n');
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      if (current !== null) hunks.push(current);
      current = { header: line, lines: [] };
      continue;
    }
    if (current !== null) {
      current.lines.push(line);
      if (line.startsWith('+') && !line.startsWith('+++')) added += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) removed += 1;
    }
  }
  if (current !== null) hunks.push(current);
  return { hunks, added, removed };
}

// ─── 下行帧：content.block（bridge → 浏览器；独立于 delegation.card / card.update） ───

export const contentBlockMessageSchema = z.object({
  type: z.literal('content.block'),
  /** 归属委派任务（前台按 tool_call_id 匹配时带上；无则不携带）。 */
  delegationId: z.string().min(1).optional(),
  /** 产出该块的前台 tool_call_id（前台匹配键）。 */
  toolCallId: z.string().min(1).optional(),
  seq: z.number().int().positive(),
  block: contentBlockSchema,
  ts: z.number(),
});
export type ContentBlockMessage = z.infer<typeof contentBlockMessageSchema>;

/**
 * 上行帧：content.block.action（浏览器 → bridge）。
 * 用户在卡上点了动作（插入代码 / 打开文件 / 复制留痕等）——走 REST 或 WS 上行，
 * 由应用侧处理，不进 O5（与 canvas 的 user 事件同款纪律）。
 */
export const contentBlockActionSchema = z.object({
  type: z.literal('content.block.action'),
  blockId: z.string().min(1),
  /** 动作名（应用侧定义：insert / open_path / copy…）。 */
  action: z.string().min(1),
  payload: z.unknown().optional(),
});
export type ContentBlockAction = z.infer<typeof contentBlockActionSchema>;

/**
 * admin-server 面向内容块存储的网关（由 core 实现并注入；同 CanvasGateway 模式）。
 *
 * 为什么需要 REST 而不只有下行帧：帧只到「发起展示的那一条连接」——页面刷新、
 * 换设备、历史会话回看都拿不到。需求里「前台通过 Tool Call ID 匹配对应 Card」
 * 要成立，浏览器必须能按会话/按调用反查库里已有的块。
 */
export interface ContentBlockGateway {
  /** 按块号取（不存在回 undefined）。 */
  get(blockId: string): ContentBlockRecord | undefined;
  /** 会话内的块（创建序）。 */
  listBySession(sessionId: string, limit?: number): ContentBlockRecord[];
  /** 按前台 tool_call_id 反查（需求里的「编号与 Tool Call ID 绑定」正查）。 */
  listByToolCall(toolCallId: string): ContentBlockRecord[];
  /** 任务内的块（创建序）。 */
  listByTask(taskId: string, limit?: number): ContentBlockRecord[];
}
