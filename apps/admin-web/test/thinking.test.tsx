/**
 * 模型思考流（store/thinking.ts）：transcript.think begin / delta / end 归并、漏帧容错、空壳不留、
 * 环形上限、会话结束兜底收口、wire 回灌重建；活动流把思考渲染成默认折叠的弱化块。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WireEventRecord } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { THINK_MAX_ENTRIES, applyThinkFrame, finalizeThinks, isThinkFrame, rebuildThinks, useThinkStream, type ThinkEntry, type TranscriptThinkFrame } from '../src/store/thinking';
import { ActivityStream } from '../src/components/workspace/ActivityStream';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity;
const frame = (phase: TranscriptThinkFrame['phase'], text = ''): TranscriptThinkFrame => ({ type: 'transcript.think', phase, text });

function run(frames: TranscriptThinkFrame[]): ThinkEntry[] {
  let entries: ThinkEntry[] = [];
  frames.forEach((item, index) => {
    entries = applyThinkFrame(entries, item, 1_000 + index, index + 1);
  });
  return entries;
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  useThinkStream.getState().reset();
});

describe('applyThinkFrame', () => {
  it('begin → delta → delta → end：一条已收口条目，文字拼全，ts 取首帧', () => {
    const entries = run([frame('begin'), frame('delta', '先看'), frame('delta', '日程'), frame('end', '。')]);
    expect(entries).toEqual([{ id: 1, ts: 1_000, text: '先看日程。', open: false }]);
  });

  it('进行中：尾条目 open=true；漏了 begin 的 delta 另开条目不丢字', () => {
    expect(run([frame('begin', '想'), frame('delta', '一下')])).toEqual([{ id: 1, ts: 1_000, text: '想一下', open: true }]);
    expect(run([frame('delta', '直接来的增量')])).toEqual([{ id: 1, ts: 1_000, text: '直接来的增量', open: true }]);
  });

  it('begin 时尾条目还开着：先收口再开新条目', () => {
    const entries = run([frame('begin', '第一段'), frame('begin', '第二段')]);
    expect(entries.map((entry) => [entry.text, entry.open])).toEqual([
      ['第一段', false],
      ['第二段', true],
    ]);
  });

  it('end 无开着的条目：带字补一条已收口；不带字原引用返回', () => {
    expect(run([frame('end', '孤立的结尾')])).toEqual([{ id: 1, ts: 1_000, text: '孤立的结尾', open: false }]);
    const before: ThinkEntry[] = [{ id: 1, ts: 1, text: 'x', open: false }];
    expect(applyThinkFrame(before, frame('end'), 2, 2)).toBe(before);
    expect(applyThinkFrame(before, frame('delta', ''), 2, 2)).toBe(before);
  });

  it('空壳（begin 后直接收口）不留', () => {
    expect(run([frame('begin'), frame('end')])).toEqual([]);
    expect(run([frame('begin'), frame('begin', '真内容'), frame('end')])).toEqual([{ id: 2, ts: 1_001, text: '真内容', open: false }]);
  });

  it('环形上限', () => {
    const frames = Array.from({ length: THINK_MAX_ENTRIES + 5 }, (_, index) => frame('end', `t${index}`));
    const entries = run(frames);
    expect(entries).toHaveLength(THINK_MAX_ENTRIES);
    expect(entries[0]?.text).toBe('t5');
  });
});

describe('收口与回灌', () => {
  it('finalizeThinks：开着的尾条目收口；空的丢掉；已收口原引用返回', () => {
    expect(finalizeThinks([{ id: 1, ts: 1, text: '想到一半', open: true }])).toEqual([{ id: 1, ts: 1, text: '想到一半', open: false }]);
    expect(finalizeThinks([{ id: 1, ts: 1, text: '  ', open: true }])).toEqual([]);
    const closed: ThinkEntry[] = [{ id: 1, ts: 1, text: 'a', open: false }];
    expect(finalizeThinks(closed)).toBe(closed);
  });

  it('isThinkFrame：只认 type + 三种 phase', () => {
    expect(isThinkFrame(frame('delta', 'x'))).toBe(true);
    expect(isThinkFrame({ type: 'transcript.think', phase: 'middle', text: 'x' })).toBe(false);
    expect(isThinkFrame({ type: 'transcript.delta', role: 'assistant', text: 'x' })).toBe(false);
    expect(isThinkFrame(null)).toBe(false);
  });

  it('rebuildThinks：wire 行按落账时刻重建、全部收口，脏行跳过', () => {
    const row = (ordinal: number, eventJson: string, eventType = 'transcript.think'): WireEventRecord => ({
      sessionId: 'interaction-1',
      generation: 1,
      ordinal,
      direction: 'down',
      eventType,
      eventJson,
      sizeBytes: 1,
      createdAt: 10_000 + ordinal,
    });
    const entries = rebuildThinks([
      row(1, JSON.stringify(frame('begin', '比较'))),
      row(2, '{broken'),
      row(3, JSON.stringify(frame('delta', '两个方案'))),
      row(4, JSON.stringify({ type: 'transcript.delta', role: 'assistant', text: '不是思考' }), 'transcript.delta'),
      row(5, JSON.stringify(frame('delta', '，选 B'))),
    ]);
    expect(entries).toEqual([{ id: 1, ts: 10_001, text: '比较两个方案，选 B', open: false }]);
  });

  it('store：apply / finalize / replace', () => {
    const store = useThinkStream.getState();
    store.apply(frame('begin', '实时'));
    expect(useThinkStream.getState().entries).toMatchObject([{ text: '实时', open: true }]);
    store.finalize();
    expect(useThinkStream.getState().entries).toMatchObject([{ text: '实时', open: false }]);
    store.replace([{ id: 42, ts: 1, text: '回灌', open: false }]);
    store.apply(frame('end', '新的'));
    const ids = useThinkStream.getState().entries.map((entry) => entry.id);
    expect(ids[0]).toBe(42);
    expect(ids[1]).toBeGreaterThan(42);
  });
});

describe('活动流渲染', () => {
  it('思考收纳成过程组：收口的折叠成一行「思考 · 1 段 · 预览」；实时的在流尾自动展开、显示「思考中…」', () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActivityStream
          transcript={[{ id: 1, role: 'assistant', text: '好的，帮你定周三。', ts: 3_000, closed: true }]}
          thinks={[
            { id: 1, ts: 2_000, text: '用户要定会议，先看日程', open: false },
            { id: 2, ts: 4_000, text: '再确认一下参会人', open: true },
          ]}
          delegationEvents={[]}
          delegationMessages={{}}
          delegations={[]}
          interrupts={[]}
        />
      </QueryClientProvider>,
    );
    // 两个思考组：第一个被口播切开、已收口 → 折叠一行（预览在组头）；第二个 open 且在流尾 → 自动展开，展开体里是思考折叠块
    expect(html.match(/class="cpm-process-group/g)).toHaveLength(2);
    expect(html).toContain(`>${zh.process.thinking}<`);
    expect(html).toContain(zh.process.segments(1));
    expect(html).toContain(`>${zh.process.thinkingLive}<`);
    expect(html.match(/cpm-think-fold/g)).toHaveLength(1);
    expect(html).toContain(zh.think.live);
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-expanded="true"');
    // 时间顺序：思考（2s）→ 口播（3s）→ 实时思考（4s）
    expect(html.indexOf('用户要定会议')).toBeLessThan(html.indexOf('好的，帮你定周三。'));
    expect(html.indexOf('好的，帮你定周三。')).toBeLessThan(html.indexOf('再确认一下参会人'));
  });
});
