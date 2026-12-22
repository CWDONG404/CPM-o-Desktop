/**
 * 两遍式转写在对话页（store/partialTranscript.ts + appendTranscriptDelta + ActivityStream）：
 * - 临时字另起一条弱化气泡、之后原位更新；定稿原位替换（不另起、位置不动）；迟到的临时字 / 重复定稿作废；
 *   discard 撤掉临时气泡；定稿绝不并进别的段的临时气泡；没开流式时定稿照旧并进尾条目并记下录音段 id；
 * - 端到端（模拟下行帧序列）：一段话从头到尾只有一个用户气泡，文字从临时换成定稿；
 * - 渲染：临时气泡带 data-partial="1" + 弱化样式 + 悬停说明，定稿后去掉。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { ActivityStream } from '../src/components/workspace/ActivityStream';
import type { TranscriptEntry } from '../src/store/interactionSession';
import { INITIAL_INTERRUPT_GATE, appendTranscriptDelta } from '../src/store/interruptGate';
import { applyFinalTranscript, applyTranscriptPartial } from '../src/store/partialTranscript';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN').activity;

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

let nextId = 0;
const create = (fields: Omit<TranscriptEntry, 'id' | 'ts'>): TranscriptEntry => {
  nextId += 1;
  return { id: nextId, ts: 1_000 + nextId, ...fields };
};

type Frame =
  | { type: 'partial'; utteranceId: string; text: string; discard?: boolean }
  | { type: 'final'; utteranceId?: string; text: string }
  | { type: 'assistant'; text: string; turn?: number };

/** 与 store/interactionSession 的 transcript.partial / transcript.delta 分支同一套接线。 */
function run(frames: Frame[], start: TranscriptEntry[] = []): TranscriptEntry[] {
  let transcript = start;
  for (const frame of frames) {
    if (frame.type === 'partial') {
      transcript = applyTranscriptPartial(transcript, frame, create);
    } else if (frame.type === 'final') {
      const delta = { role: 'user' as const, text: frame.text, ...(frame.utteranceId !== undefined ? { utteranceId: frame.utteranceId } : {}) };
      transcript = applyFinalTranscript(transcript, delta) ?? appendTranscriptDelta(transcript, delta, INITIAL_INTERRUPT_GATE, create);
    } else {
      transcript = appendTranscriptDelta(transcript, { role: 'assistant', text: frame.text, ...(frame.turn !== undefined ? { turn: frame.turn } : {}) }, INITIAL_INTERRUPT_GATE, create);
    }
  }
  return transcript;
}

describe('临时字 → 定稿', () => {
  it('一段话从头到尾只有一个用户气泡：临时字原位更新，定稿原位替换（位置、id 不变）', () => {
    const transcript = run([
      { type: 'partial', utteranceId: 'u1', text: '帮我' },
      { type: 'partial', utteranceId: 'u1', text: '帮我查一下' },
      { type: 'partial', utteranceId: 'u1', text: '帮我查一下北京天' },
      { type: 'final', utteranceId: 'u1', text: '帮我查一下北京天气。' },
    ]);
    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({ role: 'user', text: '帮我查一下北京天气。', utteranceIds: ['u1'] });
    expect(transcript[0]?.partial).toBeUndefined();
  });

  it('文字没变的临时字原引用返回（不触发重渲染）；迟到的临时字与重复定稿作废', () => {
    const first = run([{ type: 'partial', utteranceId: 'u1', text: '你好' }]);
    expect(applyTranscriptPartial(first, { utteranceId: 'u1', text: '你好' }, create)).toBe(first);
    const done = run([{ type: 'final', utteranceId: 'u1', text: '你好在吗' }], first);
    expect(applyTranscriptPartial(done, { utteranceId: 'u1', text: '你好在' }, create)).toBe(done);
    expect(applyFinalTranscript(done, { utteranceId: 'u1', text: '你好在吗' })).toBe(done);
    expect(applyTranscriptPartial(done, { utteranceId: 'u1', text: '', discard: true }, create)).toBe(done);
  });

  it('discard 撤掉临时气泡；空临时字不起气泡', () => {
    const transcript = run([
      { type: 'partial', utteranceId: 'u1', text: '嗯' },
      { type: 'partial', utteranceId: 'u1', text: '', discard: true },
      { type: 'partial', utteranceId: 'u2', text: '' },
    ]);
    expect(transcript).toEqual([]);
  });

  it('定稿绝不并进别的段的临时气泡：A 定稿后 B 在说，A 的重复帧 / 无 id 定稿都不碰 B', () => {
    const transcript = run([
      { type: 'partial', utteranceId: 'a', text: '第一句' },
      { type: 'final', utteranceId: 'a', text: '第一句。' },
      { type: 'partial', utteranceId: 'b', text: '第二' },
      { type: 'final', text: '老服务端的定稿' },
    ]);
    expect(transcript.map((entry) => [entry.text, entry.partial === true])).toEqual([
      ['第一句。', false],
      ['第二', true],
      ['老服务端的定稿', false],
    ]);
  });

  it('助手插话：临时气泡之后另起助手气泡；定稿回来仍在原位', () => {
    const transcript = run([
      { type: 'partial', utteranceId: 'u1', text: '今天' },
      { type: 'assistant', text: '我在听。', turn: 1 },
      { type: 'final', utteranceId: 'u1', text: '今天天气怎么样？' },
    ]);
    expect(transcript.map((entry) => [entry.role, entry.text])).toEqual([
      ['user', '今天天气怎么样？'],
      ['assistant', '我在听。'],
    ]);
  });

  it('没开流式（只有定稿）：相邻定稿照旧并进一个气泡，并记下每段的录音段 id', () => {
    const transcript = run([
      { type: 'final', utteranceId: 'a', text: '你好' },
      { type: 'final', utteranceId: 'b', text: '在吗' },
    ]);
    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({ text: '你好在吗', utteranceIds: ['a', 'b'] });
  });
});

describe('活动流渲染', () => {
  const render = (transcript: TranscriptEntry[]): string => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <ActivityStream transcript={transcript} delegationEvents={[]} delegationMessages={{}} delegations={[]} interrupts={[]} />
      </QueryClientProvider>,
    );
  };

  it('临时气泡弱化显示（data-partial + 悬停说明），定稿后原位变成普通气泡、气泡数不变', () => {
    const partial = run([{ type: 'partial', utteranceId: 'u1', text: '帮我写一个' }]);
    const before = render(partial);
    expect(before).toContain('data-partial="1"');
    expect(before).toContain('cpm-utterance-partial');
    expect(before).toContain(zh.partialHint);
    expect(before).toContain('帮我写一个');
    const after = render(run([{ type: 'final', utteranceId: 'u1', text: '帮我写一个 AI 介绍的 HTML 并且打开。' }], partial));
    expect(after).not.toContain('data-partial');
    expect(after).toContain('帮我写一个 AI 介绍的 HTML 并且打开。');
    expect(after.match(/cpm-utterance-text/g)).toHaveLength(before.match(/cpm-utterance-text/g)?.length ?? -1);
  });

  it('打字光标只表示「还在说」：用户临时字有光标、定稿后没有（哪怕条目还没收口）；助手没收口照旧有光标', () => {
    const partial = run([{ type: 'partial', utteranceId: 'u1', text: '帮我写一个' }]);
    expect(render(partial)).toContain('cpm-typing-caret');
    const final = run([{ type: 'final', utteranceId: 'u1', text: '帮我写一个 AI 介绍的 HTML。' }], partial);
    expect(final.at(-1)?.closed).not.toBe(true);
    expect(render(final)).not.toContain('cpm-typing-caret');
    const speaking: TranscriptEntry[] = [{ ...(final[0] as TranscriptEntry), id: 999, role: 'assistant', text: '好，我这就', closed: false, utteranceIds: undefined }];
    expect(render(speaking)).toContain('cpm-typing-caret');
  });
});
