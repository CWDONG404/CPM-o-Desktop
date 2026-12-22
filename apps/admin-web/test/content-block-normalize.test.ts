/**
 * 浏览器侧内容块归一化 + 活动流承载单测。
 *
 * normalizeContentBlock 是协议层 coerceContentBlock 的无 zod 对照实现
 * （前端不引 zod，见 store/contentBlocks.ts 注释），这里按同一批样本钉住两边口径；
 * 活动流验证内容卡片确实按 blockId 去重、按时间进流。
 *
 * 与 card-normalize.test.ts 并列、互不引用——两条通路各自钉各自的口径。
 */
import { describe, expect, it } from 'vitest';
import type { ContentBlockMessage, DelegationUpdateMessage } from '@cpmo/protocol';
import { coerceContentBlock } from '@cpmo/protocol';
import { CONTENT_BLOCK_KINDS, describeContentBlock, normalizeContentBlock } from '../src/store/contentBlocks';
import { buildActivityFeed, type ActivityContentBlock } from '../src/store/activity';

const CODE_BLOCK = {
  kind: 'code',
  blockId: 'blk_1',
  title: '冒泡排序',
  subtitle: null,
  language: 'python',
  body: 'def f(xs):\n    return sorted(xs)',
  lineCount: 2,
  charCount: 31,
  truncated: false,
  filePath: 'sort.py',
};

const DIFF_BLOCK = {
  kind: 'diff',
  blockId: 'blk_2',
  title: '改排序',
  subtitle: null,
  language: 'diff',
  body: '@@ -1 +1,2 @@\n-a\n+b\n+c',
  lineCount: 4,
  charCount: 22,
  truncated: false,
  filePath: 'sort.py',
  hunks: [{ header: '@@ -1 +1,2 @@', lines: ['-a', '+b', '+c'] }],
  addedLines: 2,
  removedLines: 1,
};

const MARKDOWN_BLOCK = {
  kind: 'markdown',
  blockId: 'blk_3',
  title: '调研',
  subtitle: null,
  language: 'markdown',
  body: '# 标题\n\n正文。',
  lineCount: 3,
  charCount: 9,
  truncated: false,
};

const SAMPLES = [CODE_BLOCK, DIFF_BLOCK, MARKDOWN_BLOCK];

describe('normalizeContentBlock（与协议层同口径）', () => {
  it('三型全部通过，且覆盖全部 kind', () => {
    const seen = new Set<string>();
    for (const sample of SAMPLES) {
      expect(normalizeContentBlock(sample), `块型 ${sample.kind} 应通过`).not.toBeNull();
      // 双侧实现必须同判：同一份样本，前端归一化与协议归一化结论一致
      expect(coerceContentBlock(sample)).not.toBeNull();
      seen.add(sample.kind);
    }
    expect([...seen].sort()).toEqual([...CONTENT_BLOCK_KINDS].sort());
  });

  it('show_card 的卡型一律拒绝（两条通路不串门）', () => {
    for (const type of ['text', 'feedback', 'list', 'score', 'weather', 'map', 'chart']) {
      expect(normalizeContentBlock({ ...CODE_BLOCK, kind: type })).toBeNull();
    }
  });

  it('坏数据回 null（不抛错，不进渲染）', () => {
    expect(normalizeContentBlock(null)).toBeNull();
    expect(normalizeContentBlock([])).toBeNull();
    expect(normalizeContentBlock('blk_1')).toBeNull();
    expect(normalizeContentBlock({ ...CODE_BLOCK, lineCount: -1 })).toBeNull();
    expect(normalizeContentBlock({ ...CODE_BLOCK, language: 'brainfuck' })).toBeNull();
    expect(normalizeContentBlock({ ...CODE_BLOCK, extra: 1 })).toBeNull();
    const { hunks: _hunks, ...noHunks } = DIFF_BLOCK;
    expect(normalizeContentBlock(noHunks)).toBeNull();
    expect(normalizeContentBlock({ ...DIFF_BLOCK, hunks: [{ header: 1, lines: [] }] })).toBeNull();
  });

  it('摘要行区分 code / diff', () => {
    expect(describeContentBlock(CODE_BLOCK)).toBe('sort.py · 2 行');
    expect(describeContentBlock(DIFF_BLOCK)).toBe('4 行 · +2 −1');
    expect(describeContentBlock(MARKDOWN_BLOCK)).toBe('3 行');
  });
});

describe('活动流承载内容卡片', () => {
  const delegationEvents: DelegationUpdateMessage[] = [
    { type: 'delegation.update', delegationId: 'task_1', status: 'queued', summary: '已委派', ts: 100 },
  ];

  const message = (blockId: string, ts: number): ContentBlockMessage => ({
    type: 'content.block',
    delegationId: 'task_1',
    toolCallId: 'call_1',
    seq: Number(blockId.split('_')[1]),
    block: { ...CODE_BLOCK, blockId },
    ts,
  });

  it('按 blockId 去重（重连回灌与实时同口径，同块只出一张）', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents,
      messagesByDelegation: {},
      contentBlocks: [message('blk_1', 200), message('blk_1', 210), message('blk_2', 220)],
      interrupts: [],
    });
    const blocks = feed.filter((item): item is ActivityContentBlock => item.kind === 'contentBlock');
    expect(blocks).toHaveLength(2);
    expect(blocks.map((item) => item.block.blockId)).toEqual(['blk_1', 'blk_2']);
    expect(blocks[0]?.toolCallId).toBe('call_1');
  });

  it('内容卡片按时间穿插进流（不改变其它条目顺序）', () => {
    const feed = buildActivityFeed({
      transcript: [{ id: 1, role: 'user', text: '帮我写个排序', ts: 50, closed: true }],
      delegationEvents,
      messagesByDelegation: {},
      contentBlocks: [message('blk_1', 150)],
      interrupts: [],
    });
    expect(feed.map((item) => item.kind)).toEqual(['utterance', 'delegated', 'contentBlock']);
  });

  it('缺省 contentBlocks 时不产条目（老会话回灌不受影响）', () => {
    const feed = buildActivityFeed({ transcript: [], delegationEvents, messagesByDelegation: {}, interrupts: [] });
    expect(feed.filter((item) => item.kind === 'contentBlock')).toHaveLength(0);
  });
});
