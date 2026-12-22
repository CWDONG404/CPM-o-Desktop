/**
 * 委派中间消息增量合并（纯函数层）：seq 去重 / 升序 / 上界截断——
 * 与服务端环形 128 条 + after 增量语义对齐。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage } from '@cpmo/protocol';
import {
  DELEGATION_MESSAGES_MAX,
  formatPhase,
  formatProgress,
  mergeDelegationMessages,
} from '../src/components/workspace/delegationMessages';
import { getMessages } from '../src/i18n/messages';

const zh = getMessages('zh-CN').activity;
const en = getMessages('en').activity;

const msg = (seq: number, content = `m${seq}`): BrainTaskMessage => ({
  seq,
  taskId: 'task-1',
  role: 'assistant',
  kind: 'progress',
  content,
  iteration: 1,
  ts: 1_000 + seq,
});

describe('mergeDelegationMessages', () => {
  it('空增量原样返回（不重建引用内容）', () => {
    const prev = [msg(1), msg(2)];
    expect(mergeDelegationMessages(prev, [])).toEqual(prev);
  });

  it('增量页追加到尾部并保持 seq 升序', () => {
    const merged = mergeDelegationMessages([msg(1), msg(2)], [msg(4), msg(3)]);
    expect(merged.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it('同 seq 去重且以新页为准（大脑重启 seq 重来的极端情况）', () => {
    const merged = mergeDelegationMessages([msg(2, 'old')], [msg(2, 'new')]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.content).toBe('new');
  });

  it('超过上界只保留最新一段（与服务端环形语义一致）', () => {
    const prev = Array.from({ length: DELEGATION_MESSAGES_MAX }, (_, i) => msg(i + 1));
    const merged = mergeDelegationMessages(prev, [msg(DELEGATION_MESSAGES_MAX + 1)]);
    expect(merged).toHaveLength(DELEGATION_MESSAGES_MAX);
    expect(merged[0]!.seq).toBe(2);
    expect(merged[merged.length - 1]!.seq).toBe(DELEGATION_MESSAGES_MAX + 1);
  });
});

describe('formatProgress', () => {
  it('等你回答：露出问题本身；其余阶段带工具名（阶段词 / 拼接件来自文案包）', () => {
    const base = { round: 2, maxRounds: 9, elapsedMs: 12_400, ts: 0 };
    expect(formatProgress({ ...base, phase: 'awaiting_user', tool: 'ask_user', note: '从哪个城市出发？' }, zh)).toBe(
      '第 2/9 轮 · 等你回答：从哪个城市出发？ · 已 12s',
    );
    expect(formatProgress({ ...base, phase: 'tool', tool: 'web_search' }, zh)).toBe('第 2/9 轮 · 执行工具 web_search · 已 12s');
    expect(formatProgress({ ...base, phase: 'tool', tool: 'web_search' }, en)).toBe('Round 2/9 · Running tool web_search · 12s elapsed');
    expect(formatPhase({ ...base, phase: 'tool', tool: 'web_search' }, zh)).toBe('执行工具 web_search');
    expect(formatPhase({ ...base, phase: 'thinking' }, zh)).toBe('推理中');
  });

  it('同轮并行批次：显示已完成 / 总数与仍在执行的工具', () => {
    const base = { round: 3, maxRounds: 8, elapsedMs: 5_000, ts: 0 };
    expect(
      formatProgress({ ...base, phase: 'tool', tool: 'web_search、read_web', parallel: { total: 3, done: 1, tools: ['web_search', 'read_web'] } }, zh),
    ).toBe('第 3/8 轮 · 执行工具 并行 1/3（web_search、read_web） · 已 5s');
    expect(formatProgress({ ...base, phase: 'tool', tool: 'run_subtask', parallel: { total: 2, done: 2, tools: [] } }, zh)).toBe(
      '第 3/8 轮 · 执行工具 并行 2/2 · 已 5s',
    );
  });
});
