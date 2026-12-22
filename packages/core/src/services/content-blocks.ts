/**
 * ContentBlockStore —— 内容块存储（大段代码 / 文件编辑 / 超长正文的「存储块 + 展示卡」）。
 *
 * 飞书需求（2026-09-14）：「后台识别到本次回复需输出大段代码、文件编辑内容、超长任务时，
 * 需提前准备对应的展示 Card；若后台输出的代码无需存入文件，也需生成带编号的存储块，
 * 编号与交互过程中的 Tool Call ID 一一绑定关联」。
 *
 * 本服务承担「编号 + 存储 + 绑定」三件事，**完全不碰 card 通路**：
 *
 * - 编号：`blk_<seq>`，seq 由 content_blocks 表 AUTOINCREMENT 保证单调，
 *   进程重启/多块并发都不会重号（内存计数器做不到这点，所以编号的真身是 DB 行）；
 * - 存储：正文全量落库（截断只发生在上限处并标 truncated），会话重连、
 *   页面回放、wire 回灌都能按编号取回同一块；
 * - 绑定：登记时记录当时的 tool_call_id。**绑定的是前台已下发的调用**——
 *   后台 ReAct 自己的 call id 属于另一个 ID 空间，捏造它回填会被 O5 立刻掐会话
 *   （architecture §14.8），所以绑定键只认真实的前台 tool_call_id。
 *
 * 旁路纪律（同 MetricsCenter.record / WireLedgerService.record）：登记失败只丢本块，
 * 绝不反噬正在跑的 ReAct 循环——工具结果该回填还得回填。
 */
import { Context, Service } from 'cordis';
import {
  buildContentBlockHint,
  buildContentBlockShownNote,
  coerceContentBlock,
  countContentLines,
  formatContentBlockId,
  parseDiffHunks,
  type ContentBlockKind,
  type ContentBlockLanguage,
  type ContentBlockRecord,
  type ContentBlockSource,
  type ContentBlockSpec,
  type ContentBlockGateway,
  type ContentBlockHintItem,
  type DiffHunk,
} from '@cpmo/protocol';
import {
  CONTENT_BLOCK_MAX_BYTES,
  CONTENT_BLOCK_MAX_PER_SESSION,
  CONTENT_BLOCK_MAX_TITLE_CHARS,
  CONTENT_INLINE_MAX_BYTES,
} from '../constants';

declare module 'cordis' {
  interface Context {
    contentBlocks: ContentBlockStore;
  }
}

/** 登记入参：调用方给「内容」，编号与统计由服务算。 */
export interface ContentBlockRegisterInput {
  kind: ContentBlockKind;
  title: string;
  subtitle?: string | null;
  body: string;
  /** 语言标注；缺省按 kind 推断（diff→diff、markdown→markdown、code→plain）。 */
  language?: ContentBlockLanguage;
  /** 来源文件（工作区相对路径）。 */
  filePath?: string | null;
  /** 绑定的前台 tool_call_id（唯一合法挂钩；缺省=仅落库不绑调用）。 */
  toolCallId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  source?: ContentBlockSource;
}

interface ContentBlockRow {
  seq: number;
  block_id: string;
  kind: string;
  title: string;
  subtitle: string | null;
  language: string;
  body: string;
  line_count: number;
  char_count: number;
  truncated: number;
  file_path: string | null;
  hunks_json: string | null;
  added_lines: number;
  removed_lines: number;
  tool_call_id: string | null;
  session_id: string | null;
  task_id: string | null;
  source: string;
  created_at: number;
}

export class ContentBlockStore extends Service {
  /** sqlite 可选：缺席（精简测试上下文/降级）时各方法返回"查无此块"，不阻塞装载。 */
  static inject = {
    sqlite: { required: false },
  };

  constructor(ctx: Context) {
    super(ctx, 'contentBlocks', true);
  }

  /** 库不可用/未装载时退化为纯内存（测试与降级路径）。 */
  private get db() {
    return this.ctx.sqlite?.db;
  }

  /**
   * 登记一个内容块，返回可下发的展示卡（含 blockId）。
   * 超上限时只存头部并标 truncated（尾部丢弃但给出提示行）。
   */
  register(input: ContentBlockRegisterInput): ContentBlockSpec | null {
    try {
      const { body, truncated } = this.clampBody(input.body);
      const lineCount = countContentLines(body);
      const language = input.language ?? this.defaultLanguage(input.kind, input.filePath);
      const ts = Date.now();

      // 先算序号（存库后回填 block_id：AUTOINCREMENT 的真身在 DB，避免两处计数漂移）。
      const insert = this.db?.prepare(
        `INSERT INTO content_blocks (
           block_id, kind, title, subtitle, language, body, line_count, char_count, truncated,
           file_path, hunks_json, added_lines, removed_lines, tool_call_id, session_id, task_id, source, created_at
         ) VALUES ('', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const diff = input.kind === 'diff' ? parseDiffHunks(body) : null;
      const info = insert?.run(
        input.kind,
        input.title.slice(0, CONTENT_BLOCK_MAX_TITLE_CHARS),
        input.subtitle ?? null,
        language,
        body,
        lineCount,
        body.length,
        truncated ? 1 : 0,
        input.filePath ?? null,
        diff !== null ? JSON.stringify(diff.hunks) : null,
        diff?.added ?? 0,
        diff?.removed ?? 0,
        input.toolCallId ?? null,
        input.sessionId ?? null,
        input.taskId ?? null,
        input.source ?? 'background',
        ts,
      );

      // 内存兜底（无 DB 或插入失败）：编号退回时间戳尾数，仅保证本次进程内唯一。
      const seq = info !== undefined ? Number(info.lastInsertRowid) : this.fallbackSeq(ts);
      const blockId = formatContentBlockId(seq);
      this.db?.prepare(`UPDATE content_blocks SET block_id = ? WHERE seq = ?`).run(blockId, seq);

      const block: ContentBlockSpec =
        input.kind === 'diff'
          ? {
              kind: 'diff',
              blockId,
              title: input.title,
              subtitle: input.subtitle ?? null,
              language,
              body,
              lineCount,
              charCount: body.length,
              truncated,
              filePath: input.filePath ?? null,
              hunks: diff?.hunks ?? [],
              addedLines: diff?.added ?? 0,
              removedLines: diff?.removed ?? 0,
            }
          : input.kind === 'markdown'
            ? {
                kind: 'markdown',
                blockId,
                title: input.title,
                subtitle: input.subtitle ?? null,
                language,
                body,
                lineCount,
                charCount: body.length,
                truncated,
              }
            : {
                kind: 'code',
                blockId,
                title: input.title,
                subtitle: input.subtitle ?? null,
                language,
                body,
                lineCount,
                charCount: body.length,
                truncated,
                filePath: input.filePath ?? null,
              };

      this.pruneSession(input.sessionId ?? null);
      return block;
    } catch {
      // 旁路纪律：登记失败只丢本块，绝不打断 ReAct
      return null;
    }
  }

  /** 按编号取块（不存在或数据坏 → null）。 */
  get(blockId: string): ContentBlockRecord | null {
    try {
      const row = this.db
        ?.prepare(`SELECT * FROM content_blocks WHERE block_id = ?`)
        .get(blockId) as ContentBlockRow | undefined;
      if (row === undefined) return null;
      return this.rowToRecord(row);
    } catch {
      return null;
    }
  }

  /** 列会话内的块（时间升序；前端回灌与详情页用）。 */
  listBySession(sessionId: string, limit = 100): ContentBlockRecord[] {
    try {
      const rows = (this.db
        ?.prepare(`SELECT * FROM content_blocks WHERE session_id = ? ORDER BY seq ASC LIMIT ?`)
        .all(sessionId, limit) ?? []) as ContentBlockRow[];
      return rows.map((row) => this.rowToRecord(row)).filter((item): item is ContentBlockRecord => item !== null);
    } catch {
      return [];
    }
  }

  /** 列任务内的块（时间升序）。 */
  listByTask(taskId: string, limit = 100): ContentBlockRecord[] {
    try {
      const rows = (this.db
        ?.prepare(`SELECT * FROM content_blocks WHERE task_id = ? ORDER BY seq ASC LIMIT ?`)
        .all(taskId, limit) ?? []) as ContentBlockRow[];
      return rows.map((row) => this.rowToRecord(row)).filter((item): item is ContentBlockRecord => item !== null);
    } catch {
      return [];
    }
  }

  /** 按工具调用取块（前台按 tool_call_id 匹配时的反查入口）。 */
  listByToolCall(toolCallId: string): ContentBlockRecord[] {
    try {
      const rows = (this.db
        ?.prepare(`SELECT * FROM content_blocks WHERE tool_call_id = ? ORDER BY seq ASC`)
        .all(toolCallId) ?? []) as ContentBlockRow[];
      return rows.map((row) => this.rowToRecord(row)).filter((item): item is ContentBlockRecord => item !== null);
    } catch {
      return [];
    }
  }

  /**
   * 把块绑定到某个前台 tool_call_id（需求里的「编号与 Tool Call ID 一一绑定」）。
   *
   * 覆盖语义：同一块被多个前台调用引用时记最后一次——前台的展示请求才是
   * 「用户看到它的那一刻」，绑到最近一次调用对排查更有意义。
   * 块已在登记时就绑过同一 id 时是无操作（不写库）。
   */
  bindToToolCall(blockId: string, toolCallId: string): ContentBlockRecord | null {
    try {
      const current = this.get(blockId);
      if (current === null) return null;
      if (current.toolCallId !== toolCallId) {
        this.db?.prepare(`UPDATE content_blocks SET tool_call_id = ? WHERE block_id = ?`).run(toolCallId, blockId);
        current.toolCallId = toolCallId;
      }
      return current;
    } catch {
      return null;
    }
  }

  /**
   * 回填文本尾部的「已备好内容卡片」提示（前台模型据此知道要展示就调 show_card 填 tool_call_id）。
   *
   * 入参是本任务已存的块记录 + 该 delegate_task 调用的 tool_call_id（提示里回显它，
   * 让模型知道 show_card 的 tool_call_id 该填什么）。小块（正文字节 < 内联门槛）连正文一并给，
   * 大块只给元信息、正文不进模型上下文——阈值判定在这里做（服务端拿得到正文与常量），
   * 协议层的 buildContentBlockHint 只管拼字符串。
   */
  hintFor(records: readonly ContentBlockRecord[], toolCallId: string): string {
    return buildContentBlockHint(this.hintItems(records), toolCallId);
  }

  /**
   * 内容卡片已随结论自动展示（interaction.contentBlockAutoShow，默认开）时的尾注：
   * 只告诉前台「已在屏幕上」、一句话转述即可，不再引导调 show_card。小块同样附正文（追问细节用）。
   */
  shownNoteFor(records: readonly ContentBlockRecord[]): string {
    return buildContentBlockShownNote(this.hintItems(records));
  }

  /** 块记录 → 提示条目（小块附正文的阈值判定在这里：服务端拿得到正文与常量）。 */
  private hintItems(records: readonly ContentBlockRecord[]): ContentBlockHintItem[] {
    return records.map((record) => ({
      kind: record.block.kind,
      title: record.block.title,
      filePath: 'filePath' in record.block ? record.block.filePath : null,
      lineCount: record.block.lineCount,
      inlineBody:
        Buffer.byteLength(record.block.body, 'utf-8') < CONTENT_INLINE_MAX_BYTES ? record.block.body : null,
    }));
  }

  private rowToRecord(row: ContentBlockRow): ContentBlockRecord | null {
    let hunks: DiffHunk[] = [];
    if (row.hunks_json !== null && row.hunks_json !== '') {
      try {
        const parsed: unknown = JSON.parse(row.hunks_json);
        if (Array.isArray(parsed)) {
          hunks = parsed.flatMap((item) => {
            if (typeof item !== 'object' || item === null) return [];
            const record = item as { header?: unknown; lines?: unknown };
            if (!Array.isArray(record.lines)) return [];
            return [
              {
                header: typeof record.header === 'string' ? record.header : null,
                lines: record.lines.filter((line): line is string => typeof line === 'string'),
              },
            ];
          });
        }
      } catch {
        hunks = [];
      }
    }
    const block = coerceContentBlock({
      kind: row.kind,
      blockId: row.block_id,
      title: row.title,
      subtitle: row.subtitle,
      language: row.language,
      body: row.body,
      lineCount: row.line_count,
      charCount: row.char_count,
      truncated: row.truncated === 1,
      ...(row.kind === 'diff'
        ? {
            filePath: row.file_path,
            hunks,
            addedLines: row.added_lines,
            removedLines: row.removed_lines,
          }
        : row.kind === 'code'
          ? { filePath: row.file_path }
          : {}),
    });
    if (block === null) return null;
    return {
      blockId: row.block_id,
      seq: row.seq,
      block,
      toolCallId: row.tool_call_id,
      sessionId: row.session_id,
      taskId: row.task_id,
      source: (row.source as ContentBlockSource) ?? 'background',
      createdAt: row.created_at,
    };
  }

  /** 超上限截断（按 UTF-8 安全边界切，尾部不产生半个字符）。 */
  private clampBody(body: string): { body: string; truncated: boolean } {
    if (Buffer.byteLength(body, 'utf-8') <= CONTENT_BLOCK_MAX_BYTES) return { body, truncated: false };
    const note = `\n…（内容超 ${Math.round(CONTENT_BLOCK_MAX_BYTES / 1024)}KB 上限，已截断尾部）`;
    let head = body.slice(0, CONTENT_BLOCK_MAX_BYTES);
    while (Buffer.byteLength(head, 'utf-8') > CONTENT_BLOCK_MAX_BYTES) head = head.slice(0, -1);
    return { body: head + note, truncated: true };
  }

  /**
   * 语言缺省推断：diff/markdown 由 kind 定死；code 先看文件后缀，认不出才 plain
   * （file_write 写 .py 时卡片自动带 python 高亮，调用方不必自己判）。
   */
  private defaultLanguage(kind: ContentBlockKind, filePath?: string | null): ContentBlockLanguage {
    if (kind === 'diff') return 'diff';
    if (kind === 'markdown') return 'markdown';
    return inferLanguageFromPath(filePath ?? undefined);
  }

  /** 无 DB 时的兜底编号（时间戳尾数；仅测试/降级路径，进程内唯一即可）。 */
  private fallbackSeq(ts: number): number {
    this.fallbackCounter = (this.fallbackCounter % 1000) + 1;
    return (ts % 1_000_000_000) * 1000 + this.fallbackCounter;
  }

  private fallbackCounter = 0;

  /** 单会话存量护栏：超上限删最旧（内容块是富展示物，不无限堆积）。 */
  private pruneSession(sessionId: string | null): void {
    if (sessionId === null) return;
    try {
      this.db
        ?.prepare(
          `DELETE FROM content_blocks
            WHERE session_id = ?
              AND seq NOT IN (
                SELECT seq FROM content_blocks WHERE session_id = ? ORDER BY seq DESC LIMIT ?
              )`,
        )
        .run(sessionId, sessionId, CONTENT_BLOCK_MAX_PER_SESSION);
    } catch {
      // 旁路
    }
  }
}

/** 卡片标题长度上限（标题是给人看的一行字）。 */
/**
 * 从文件路径推断语言（登记时未显式给 language 的兜底；认不出给 plain）。
 * 放在 store 而不是调用方：语言是卡片自带属性，任何调用方都不该各自实现一套。
 */
export function inferLanguageFromPath(filePath: string | undefined): ContentBlockLanguage {
  if (filePath === undefined) return 'plain';
  const dot = filePath.lastIndexOf('.');
  if (dot < 0) return 'plain';
  const ext = filePath.slice(dot + 1).toLowerCase();
  return CONTENT_BLOCK_EXT_LANGUAGE[ext] ?? 'plain';
}

const CONTENT_BLOCK_EXT_LANGUAGE: Record<string, ContentBlockLanguage> = {
  py: 'python',
  ts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  sh: 'bash',
  bash: 'bash',
  zsh: 'shell',
  sql: 'sql',
  html: 'html',
  htm: 'html',
  css: 'css',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  rb: 'ruby',
  lua: 'lua',
  r: 'r',
  md: 'markdown',
  diff: 'diff',
  patch: 'diff',
};

export default ContentBlockStore;

/** admin-server 网关（同 createCanvasGateway 模式：core 实现、admin-server 只认接口）。 */
export function createContentBlockGateway(store: ContentBlockStore): ContentBlockGateway {
  return {
    get: (blockId) => store.get(blockId) ?? undefined,
    listBySession: (sessionId, limit) => (limit === undefined ? store.listBySession(sessionId) : store.listBySession(sessionId, limit)),
    listByToolCall: (toolCallId) => store.listByToolCall(toolCallId),
    listByTask: (taskId, limit) => (limit === undefined ? store.listByTask(taskId) : store.listByTask(taskId, limit)),
  };
}
