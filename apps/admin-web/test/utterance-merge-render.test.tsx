/**
 * 回放视图渲染（ActivityStream + 显示时合并的录音段），用户 10-04 那场真实会话（只读导出夹具，不含音频）：
 * - 对话页回灌口径（台账 transcript.delta + 录音段）→ 14 个话语气泡，助手回答不再碎成每秒一个；
 * - 每个气泡的 ▶ 都对上了录音段（不是「尚未落库」的禁用态）：合并气泡由多段组成，点了按顺序连播；
 * - 语音段气泡（没被话语条目认领的用户录音段）：有转写只显文案（▶ · 时长收进悬停弹层，不标来源），
 *   没转写才出播放条 + 时长 + 「未转写」。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionTranscriptItem, UtteranceItem, WireEventRecord } from '@cpmo/protocol';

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
import { VoiceMeta } from '../src/components/workspace/ActivityParts';
import type { UtterancePlayback } from '../src/hooks/useUtterancePlayback';
import { rebuildTranscript } from '../src/store/hydrate';
import { conversationFromTranscript } from '../src/store/replayData';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';
import fixture from '../../../packages/protocol/test-fixtures/session-981b43ae.json';

const zh = getMessages('zh-CN').activity;
const utterances = fixture.utterances as UtteranceItem[];
const deltas = fixture.interactionDeltas as WireEventRecord[];

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

function render(rows: UtteranceItem[], transcript: Parameters<typeof ActivityStream>[0]['transcript'] = rebuildTranscript(deltas, rows, Number.POSITIVE_INFINITY)): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <ActivityStream transcript={transcript} delegationEvents={[]} delegationMessages={{}} delegations={[]} interrupts={[]} replay={{ utterances: rows, renderTaskPanel: () => null }} />
    </QueryClientProvider>,
  );
}

/** 话语气泡的 ▶ 按钮（aria-label = 「回放：助手的话语」/「回放：我的话语」）。 */
const playButtons = (html: string, who: string): string[] => html.match(new RegExp(`<button[^>]*aria-label="${zh.playback.utteranceAria(who, false)}"[^>]*>`, 'g')) ?? [];

describe('回放视图：用户这场', () => {
  it('14 个话语气泡（8 个助手、6 个用户），没有空气泡，助手回答是整段话', () => {
    const html = render(utterances);
    expect(html.match(/class="cpm-utterance-text"/g)).toHaveLength(14);
    expect(html).toContain('解法主要有两种：代入消元法和加减消元法。代入法是把一个方程里的一个未知数用另一个表示出来，');
    expect(html).not.toMatch(/class="cpm-utterance-text"[^>]*><\/div>/);
  });

  it('每个气泡的 ▶ 都对上录音段（可点）；没有录音段时才是禁用态', () => {
    const html = render(utterances);
    const assistant = playButtons(html, zh.roles.assistant);
    const user = playButtons(html, zh.roles.user);
    expect(assistant).toHaveLength(8);
    expect(user).toHaveLength(6);
    for (const button of [...assistant, ...user]) expect(button).not.toContain('disabled');
    // 反证：没有录音段时同样的转写，▶ 全是禁用态
    const bare = render([]);
    expect(playButtons(bare, zh.roles.assistant).every((button) => button.includes('disabled'))).toBe(true);
  });
});

describe('回放页：session_transcript 一回合一条', () => {
  it('12 个气泡（助手 6 个整轮），▶ 全部可点（服务端推出的回合号在不在都一样）', () => {
    const transcript = conversationFromTranscript(fixture.sessionTranscript as SessionTranscriptItem[]).transcript;
    const turns = fixture.inferredTurns as Record<string, number>;
    for (const rows of [utterances.map((row) => ({ ...row, turn: turns[row.id] ?? null })), utterances]) {
      const html = render(rows, transcript);
      expect(html.match(/class="cpm-utterance-text"/g)).toHaveLength(12);
      const buttons = [...playButtons(html, zh.roles.assistant), ...playButtons(html, zh.roles.user)];
      expect(buttons).toHaveLength(12);
      for (const button of buttons) expect(button).not.toContain('disabled');
    }
  });
});

describe('语音段气泡：有转写只显文案，没转写才出播放条', () => {
  const T0 = Date.UTC(2026, 9, 10, 2, 0, 0);
  const voice = (overrides: Partial<UtteranceItem>): UtteranceItem => ({
    id: 'utt-v1',
    sessionId: 's1',
    role: 'user',
    startedAt: T0,
    durationMs: 640,
    text: '你好，你还在吗？',
    textSource: 'asr',
    unitFrom: 0,
    unitTo: 1,
    hasAudio: true,
    sampleRate: 16_000,
    ...overrides,
  });
  const idle: UtterancePlayback = { playingId: null, progress: 0, toggle: () => undefined, stop: () => undefined };

  it('有转写：气泡里只有文案，没有播放条 / 时长 / 「未转写」', () => {
    const html = render([voice({})], []);
    expect(html).toContain('你好，你还在吗？');
    expect(html).toContain('class="cpm-voice-text"');
    expect(html).not.toContain(zh.playback.voiceAria(false));
    expect(html).not.toContain('640 ms');
    expect(html).not.toContain(`>${zh.voice.untranscribed}<`);
  });

  it('悬停弹层：▶ + 时长、不标来源；没有音频不放 ▶，只写时长', () => {
    const full = renderToStaticMarkup(<VoiceMeta uttId="utt-v1" hasAudio durationMs={640} playback={idle} yielding={false} />);
    expect(full).toContain(zh.playback.voiceAria(false));
    expect(full).toContain('>640 ms<');
    expect(full).not.toContain('语音转写');
    const noAudio = renderToStaticMarkup(<VoiceMeta uttId="utt-v1" hasAudio={false} durationMs={2_300} playback={idle} yielding={false} />);
    expect(noAudio).not.toContain('<button');
    expect(noAudio).toContain('>2.3 s<');
  });

  it('没转写（ASR 关着 / 失败：text 空、来源 none）：播放条 + 时长 + 「未转写」照旧常显', () => {
    const html = render([voice({ text: '', textSource: 'none' })], []);
    expect(html).toContain(zh.playback.voiceAria(false));
    expect(html).toContain('640 ms');
    expect(html).toContain(`>${zh.voice.untranscribed}<`);
    expect(html).not.toContain('class="cpm-voice-text"');
  });
});
