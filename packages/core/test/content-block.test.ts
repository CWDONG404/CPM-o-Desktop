/**
 * 内容块（大段代码 / 文件编辑 / 长文卡片）契约单测。
 *
 * 与 card-contract.test.ts 并列、互不引用——两条通路各自钉各自的契约
 * （飞书需求 2026-09-14 的红线：不改动原有收 card 逻辑）。
 *
 * 覆盖：
 * - 协议层 coerceContentBlock 三型全通过、坏结构全拒、旧卡型不串门；
 * - diff 解析（hunk 切分 / 增删统计 / 解析失败不丢内容）；
 * - 前台工具入参严格校验（只认 blk_<n>，防模型编造编号）；
 * - 存储服务：编号单调、绑定 tool_call_id、超上限截断、按会话/任务/调用反查。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { Context } from 'cordis';
import {
  CONTENT_BLOCK_KINDS,
  coerceContentBlock,
  countContentLines,
  formatContentBlockId,
  parseDiffHunks,
  parseContentBlockSeq,
  buildContentBlockHint,
  type ContentBlockHintItem,
} from '@cpmo/protocol';
import { ContentBlockStore } from '../src/services/content-blocks';
import { SqliteService } from '../src/services/sqlite';
import { MEMORY_DB } from '../src/constants';

const CODE_BLOCK = {
  kind: 'code',
  blockId: 'blk_1',
  title: '冒泡排序',
  subtitle: null,
  language: 'python',
  body: 'def bubble(xs):\n    return sorted(xs)\n',
  lineCount: 3,
  charCount: 45,
  truncated: false,
  filePath: 'sort.py',
};

const DIFF_BLOCK = {
  kind: 'diff',
  blockId: 'blk_2',
  title: '改排序',
  subtitle: '来自 file_write',
  language: 'diff',
  body: '@@ -1,2 +1,3 @@\n-old\n+new\n+extra\n context',
  lineCount: 5,
  charCount: 40,
  truncated: false,
  filePath: 'sort.py',
  hunks: [{ header: '@@ -1,2 +1,3 @@', lines: ['-old', '+new', '+extra', ' context'] }],
  addedLines: 2,
  removedLines: 1,
};

const MARKDOWN_BLOCK = {
  kind: 'markdown',
  blockId: 'blk_3',
  title: '调研结论',
  subtitle: null,
  language: 'markdown',
  body: '# 标题\n\n正文段落。',
  lineCount: 3,
  charCount: 15,
  truncated: false,
};

describe('coerceContentBlock（协议层归一化）', () => {
  it('三型全部通过，覆盖全部 kind', () => {
    const seen = new Set<string>();
    for (const block of [CODE_BLOCK, DIFF_BLOCK, MARKDOWN_BLOCK]) {
      const coerced = coerceContentBlock(block);
      expect(coerced, `块型 ${block.kind} 应通过`).not.toBeNull();
      seen.add(block.kind);
    }
    expect([...seen].sort()).toEqual([...CONTENT_BLOCK_KINDS].sort());
  });

  it('show_card 的卡型一律拒绝（两条通路不串门）', () => {
    for (const type of ['text', 'feedback', 'list', 'score', 'weather', 'map', 'chart']) {
      expect(coerceContentBlock({ ...CODE_BLOCK, kind: type }), `卡型 ${type} 不应被内容块接受`).toBeNull();
    }
  });

  it('非对象 / 缺字段 / 类型错 / 多余字段一律回 null（不抛错）', () => {
    expect(coerceContentBlock(null)).toBeNull();
    expect(coerceContentBlock([])).toBeNull();
    expect(coerceContentBlock('blk_1')).toBeNull();
    const { title: _drop, ...missingTitle } = CODE_BLOCK;
    expect(coerceContentBlock(missingTitle)).toBeNull();
    expect(coerceContentBlock({ ...CODE_BLOCK, lineCount: -1 })).toBeNull();
    expect(coerceContentBlock({ ...CODE_BLOCK, language: 'brainfuck' })).toBeNull();
    // strict：多余字段拒绝（渲染端与协议端同时钉 strict，防两侧漂移）
    expect(coerceContentBlock({ ...CODE_BLOCK, extra: 1 })).toBeNull();
    // diff 缺 hunks / 负统计拒绝
    const { hunks: _hunks, ...noHunks } = DIFF_BLOCK;
    expect(coerceContentBlock(noHunks)).toBeNull();
    expect(coerceContentBlock({ ...DIFF_BLOCK, addedLines: -1 })).toBeNull();
  });
});

describe('diff 解析与计数（纯函数）', () => {
  it('按 @@ 分节，统计增删（不把文件头 +++/--- 算进增删）', () => {
    const patch = '--- a/x.py\n+++ b/x.py\n@@ -1,2 +1,3 @@\n-old\n+new\n+extra\n context\n@@ -10,1 +11,1 @@\n-a\n+b';
    const { hunks, added, removed } = parseDiffHunks(patch);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]?.header).toBe('@@ -1,2 +1,3 @@');
    expect(added).toBe(3);
    expect(removed).toBe(2);
  });

  it('解析不出 hunk 时返回空结构（渲染端退回原样展示，绝不丢内容）', () => {
    const { hunks, added, removed } = parseDiffHunks('这不是补丁');
    expect(hunks).toEqual([]);
    expect(added).toBe(0);
    expect(removed).toBe(0);
  });

  it('行数统计不把末尾换行额外算一行', () => {
    expect(countContentLines('a\nb\n')).toBe(2);
    expect(countContentLines('a\nb')).toBe(2);
    expect(countContentLines('')).toBe(0);
  });
});

describe('内容块编号 / 回填提示（展示入口并入 show_card 后）', () => {
  it('编号格式化与解析互逆', () => {
    expect(formatContentBlockId(42)).toBe('blk_42');
    expect(parseContentBlockSeq('blk_42')).toBe(42);
    expect(parseContentBlockSeq('blk_0')).toBeNull();
    expect(parseContentBlockSeq('nope')).toBeNull();
  });

  it('回填提示回显该 delegate_task 的 tool_call_id、引导调 show_card（不再给 blk_N）', () => {
    const items: ContentBlockHintItem[] = [
      { kind: 'code', title: '冒泡排序', filePath: 'sort.py', lineCount: 3, inlineBody: null },
    ];
    const hint = buildContentBlockHint(items, 'call_delegate_1');
    // 引导用 show_card + 回显 delegate_task 的调用 id
    expect(hint).toContain('show_card');
    expect(hint).toContain('call_delegate_1');
    // 元信息可读（种类/标题/文件/行数）
    expect(hint).toContain('代码');
    expect(hint).toContain('冒泡排序');
    expect(hint).toContain('sort.py');
    // 不再暴露 blk_N 编号，也不再提旧工具名
    expect(hint).not.toContain('blk_');
    expect(hint).not.toContain('show_content_block');
    expect(buildContentBlockHint([], 'call_x')).toBe('');
  });

  it('小块带正文可口述、大块只给元信息', () => {
    const withBody = buildContentBlockHint(
      [{ kind: 'markdown', title: '短结论', lineCount: 1, inlineBody: '就一句话。' }],
      'call_1',
    );
    expect(withBody).toContain('正文');
    expect(withBody).toContain('就一句话。');
    const metaOnly = buildContentBlockHint(
      [{ kind: 'code', title: '大文件', filePath: 'big.py', lineCount: 999, inlineBody: null }],
      'call_1',
    );
    expect(metaOnly).not.toContain('正文');
  });
});

describe('ContentBlockStore（编号 / 绑定 / 截断 / 反查）', () => {
  let ctx: Context;
  let store: ContentBlockStore;

  beforeEach(async () => {
    ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    await ctx.start();
    store = ctx.contentBlocks;
  });

  it('编号单调递增且落库（blk_1、blk_2…）', () => {
    const first = store.register({ kind: 'code', title: 'A', body: 'print(1)' });
    const second = store.register({ kind: 'code', title: 'B', body: 'print(2)' });
    expect(first?.blockId).toBe('blk_1');
    expect(second?.blockId).toBe('blk_2');
    expect(store.get('blk_1')?.block.title).toBe('A');
  });

  it('diff 自动解析 hunk 与增删统计', () => {
    const block = store.register({
      kind: 'diff',
      title: '改文件',
      body: '--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c',
      filePath: 'x.py',
    });
    expect(block?.kind).toBe('diff');
    if (block?.kind !== 'diff') throw new Error('应为 diff');
    expect(block.hunks).toHaveLength(1);
    expect(block.addedLines).toBe(2);
    expect(block.removedLines).toBe(1);
  });

  it('语言按 kind 与文件后缀推断', () => {
    expect(store.register({ kind: 'code', title: 'a', body: 'x', filePath: 'a.py' })?.language).toBe('python');
    expect(store.register({ kind: 'code', title: 'b', body: 'x', filePath: 'noext' })?.language).toBe('plain');
    expect(store.register({ kind: 'markdown', title: 'c', body: 'x' })?.language).toBe('markdown');
  });

  it('超上限截断并标 truncated（尾部丢弃但给提示行）', () => {
    const huge = 'x'.repeat(300 * 1024);
    const block = store.register({ kind: 'code', title: '大文件', body: huge });
    expect(block?.truncated).toBe(true);
    expect(Buffer.byteLength(block?.body ?? '', 'utf8')).toBeLessThan(300 * 1024);
    expect(block?.body).toContain('已截断尾部');
  });

  it('绑定前台 tool_call_id（需求：编号与 Tool Call ID 一一绑定）', () => {
    const block = store.register({ kind: 'code', title: 'A', body: 'x' });
    expect(block).not.toBeNull();
    const bound = store.bindToToolCall(block!.blockId, 'call_abc');
    expect(bound?.toolCallId).toBe('call_abc');
    expect(store.listByToolCall('call_abc')).toHaveLength(1);
    // 再绑一次同一 id 是无操作；换 id 覆盖（最近一次展示更有排查价值）
    expect(store.bindToToolCall(block!.blockId, 'call_abc')?.toolCallId).toBe('call_abc');
    expect(store.bindToToolCall(block!.blockId, 'call_xyz')?.toolCallId).toBe('call_xyz');
  });

  it('按会堂 / 任务反查', () => {
    store.register({ kind: 'code', title: 'A', body: 'x', sessionId: 'sess_1', taskId: 'task_1' });
    store.register({ kind: 'code', title: 'B', body: 'y', sessionId: 'sess_1', taskId: 'task_2' });
    store.register({ kind: 'code', title: 'C', body: 'z', sessionId: 'sess_2' });
    expect(store.listBySession('sess_1')).toHaveLength(2);
    expect(store.listByTask('task_1')).toHaveLength(1);
    expect(store.listBySession('nope')).toEqual([]);
  });

  it('坏数据取回为 null（不抛错）', () => {
    expect(store.get('blk_999')).toBeNull();
    expect(store.bindToToolCall('blk_999', 'call_a')).toBeNull();
  });
});
