/**
 * 过程时间线的展示整理（components/coding/timelineView.ts）：末尾正文去重、连续工具折组、计数、目标文字。
 */
import { describe, expect, it } from 'vitest';
import type { CodingTimelineItem } from '@cpmo/protocol';
import { timelineNodes, toolCounts, toolTarget, withoutSpokenMarker, type ToolItem } from '../src/components/coding/timelineView';

const tool = (id: string, patch: Partial<ToolItem> = {}): ToolItem => ({ kind: 'tool', id, tool: 'Bash', toolKind: 'execute', title: 'git status', input: 'git status', status: 'done', ...patch });
const msg = (id: string, text: string): CodingTimelineItem => ({ kind: 'message', id, text });

describe('timelineNodes', () => {
  it('已结束：去掉末尾的正文（那是最终结果）；连续 ≥3 个工具折成一组、默认收起', () => {
    const items = [msg('m1', '先看看'), tool('t1'), tool('t2'), tool('t3'), msg('m2', '结果是…')];
    const nodes = timelineNodes(items, { live: false, dropTrailingMessage: true });
    expect(nodes.map((node) => node.kind)).toEqual(['item', 'group']);
    expect(nodes[1]).toMatchObject({ kind: 'group', open: false });
  });

  it('两个以内不折组；组里有失败 / 在跑的默认展开；正在跑时最后一组展开、末尾正文保留', () => {
    expect(timelineNodes([tool('t1'), tool('t2')], { live: false, dropTrailingMessage: true }).every((node) => node.kind === 'item')).toBe(true);
    expect(timelineNodes([tool('t1'), tool('t2', { status: 'failed' }), tool('t3')], { live: false, dropTrailingMessage: true })[0]).toMatchObject({ open: true });
    const live = timelineNodes([tool('t1'), tool('t2'), tool('t3'), msg('m', '正在说')], { live: true, dropTrailingMessage: false });
    expect(live.map((node) => node.kind)).toEqual(['group', 'item']);
    const liveTail = timelineNodes([msg('m', 'x'), tool('t1'), tool('t2'), tool('t3')], { live: true, dropTrailingMessage: false });
    expect(liveTail[1]).toMatchObject({ kind: 'group', open: true });
  });
});

describe('思考夹在工具之间（codex 每步都先想一句）', () => {
  it('并进同一组；组首尾的思考留在组外', () => {
    const thought = (id: string): CodingTimelineItem => ({ kind: 'thought', id, text: '想' });
    const nodes = timelineNodes([thought('h0'), tool('t1'), thought('h1'), tool('t2'), thought('h2'), tool('t3'), thought('h3'), msg('m', '答')], { live: false, dropTrailingMessage: true });
    expect(nodes.map((node) => (node.kind === 'group' ? `group(${node.items.map((item) => item.id).join(',')})` : node.item.id))).toEqual(['h0', 'group(t1,h1,t2,h2,t3)', 'h3']);
  });
});

describe('toolCounts / toolTarget', () => {
  it('读写都算文件；顺序固定', () => {
    expect(toolCounts([tool('a', { toolKind: 'edit' }), tool('b'), tool('c', { toolKind: 'read' }), tool('d', { toolKind: 'search' })])).toEqual([
      ['execute', 1],
      ['file', 2],
      ['search', 1],
    ]);
  });

  it('命令取第一行；路径只留最后两级，完整路径另给', () => {
    expect(toolTarget(tool('a', { input: 'python3 - <<PY\nprint(1)\nPY' }))).toEqual({ text: 'python3 - <<PY …', full: 'python3 - <<PY\nprint(1)\nPY' });
    expect(toolTarget(tool('b', { toolKind: 'edit', input: '/Users/x/repo/src/a.ts' }))).toEqual({ text: '…/src/a.ts', full: '/Users/x/repo/src/a.ts' });
  });
});

describe('withoutSpokenMarker', () => {
  it('去掉【口播摘要】那一行，其余原样', () => {
    expect(withoutSpokenMarker('结果如下\n- 7 个\n【口播摘要】项目有七个分支')).toBe('结果如下\n- 7 个');
    expect(withoutSpokenMarker('前\n【口播摘要】念的\n后')).toBe('前\n后');
    expect(withoutSpokenMarker('没有标记')).toBe('没有标记');
  });
});
