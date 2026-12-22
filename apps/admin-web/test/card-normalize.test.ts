/**
 * 浏览器侧卡片归一化 + 活动流卡片承载单测。
 *
 * normalizeCard 是协议层 coerceCard 的无 zod 对照实现（前端不引 zod，见 store/cards.ts 注释），
 * 这里按同一批样本钉住两边口径；活动流则验证卡片确实随中间消息/独立帧进流。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage, DelegationCardMessage, DelegationUpdateMessage } from '@cpmo/protocol';
import { CARD_TYPES, normalizeCard } from '../src/store/cards';
import { buildActivityFeed, type ActivityBackstage, type ActivityCard } from '../src/store/activity';
import examplesDocument from '../../../packages/protocol/test-fixtures/show-card-v2-examples.json';

const LIST_CARD = {
  type: 'list',
  title: '搜索结果',
  rows: [{ title: '第一条', subtitle: null, trailing: 'https://a', selected: null }],
};

describe('normalizeCard（与协议层 coerceCard 同口径）', () => {
  it('附件中的十条 v2 示例全部通过', () => {
    const seen = new Set<string>();
    for (const example of examplesDocument.examples) {
      expect(normalizeCard(example.card), `卡型 ${example.card.type} 应通过`).not.toBeNull();
      seen.add(example.card.type);
    }
    expect([...seen].sort()).toEqual([...CARD_TYPES].sort());
  });

  it('旧 type / 非对象 / 数组一律回 null（坏卡片不进渲染）', () => {
    for (const type of ['hint', 'emoji', 'animation', 'stat', 'choice', 'custom', 'chart']) {
      expect(normalizeCard({ type }), `旧卡型 ${type} 应拒绝`).toBeNull();
    }
    expect(normalizeCard({})).toBeNull();
    expect(normalizeCard('list')).toBeNull();
    expect(normalizeCard(null)).toBeNull();
    expect(normalizeCard(undefined)).toBeNull();
    expect(normalizeCard([LIST_CARD])).toBeNull();
  });

  it('缺显式 null、空集合、额外字段和 feedback 非互斥值回 null', () => {
    expect(normalizeCard({ type: 'text', title: 'x', lines: ['y'], emoji: null })).toBeNull();
    expect(normalizeCard({ type: 'text', title: 'x', lines: [], emoji: null, tone: null })).toBeNull();
    expect(normalizeCard({ type: 'text', title: 'x', lines: ['y'], emoji: null, tone: null, extra: true })).toBeNull();
    expect(normalizeCard({ type: 'feedback', caption: 'x', emoji: null, animation: null })).toBeNull();
    expect(normalizeCard({ type: 'feedback', caption: 'x', emoji: '🎉', animation: 'success' })).toBeNull();
  });
});

describe('活动流承载卡片', () => {
  const message = (card?: unknown): BrainTaskMessage => ({
    seq: 1,
    taskId: 'd1',
    role: 'tool',
    kind: 'tool_result',
    content: '[web_search] 搜到 5 条',
    ...(card !== undefined ? { card: card as BrainTaskMessage['card'] } : {}),
    iteration: 1,
    ts: 2_000,
  });
  const started: DelegationUpdateMessage = {
    type: 'delegation.update',
    delegationId: 'd1',
    status: 'running',
    summary: '查天气',
    ts: 1_000,
  };

  it('tool_result 自带卡片 → backstage 行带 card（工具结果直出）', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [started],
      messagesByDelegation: { d1: [message(LIST_CARD)] },
      interrupts: [],
    });
    const backstage = feed.find((item) => item.kind === 'backstage') as ActivityBackstage;
    expect(backstage.card).toEqual(LIST_CARD);
  });

  it('无卡片的中间消息不凭空长出 card 字段', () => {
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [started],
      messagesByDelegation: { d1: [message()] },
      interrupts: [],
    });
    const backstage = feed.find((item) => item.kind === 'backstage') as ActivityBackstage;
    expect(backstage.card).toBeUndefined();
  });

  it('show_card 转发的独立卡片单独入流，同委派同刻只留一张', () => {
    const card: DelegationCardMessage = {
      type: 'delegation.card',
      delegationId: 'd1',
      card: LIST_CARD as DelegationCardMessage['card'],
      ts: 3_000,
    };
    const feed = buildActivityFeed({
      transcript: [],
      delegationEvents: [started],
      messagesByDelegation: {},
      // 断线重连回灌可能把同一帧带回来两次，这里钉住去重
      cards: [card, { ...card }],
      interrupts: [],
    });
    const cards = feed.filter((item) => item.kind === 'card') as ActivityCard[];
    expect(cards).toHaveLength(1);
    expect(cards[0]!.delegationId).toBe('d1');
    expect(cards[0]!.ts).toBe(3_000);
  });
});
