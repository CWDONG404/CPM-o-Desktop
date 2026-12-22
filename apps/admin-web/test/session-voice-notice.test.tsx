/**
 * 会话内音色核对提示（store/sessionVoice 纯函数 + components/chat/SessionVoiceNotice）：
 * - 只有 replaced / unreported 需要提示（ok / 还没回报不提示）；toast 去重：同一场会话同一种结果只弹一次，换结果 / 换会话再弹；
 * - 文案：replaced 带实际音色（预置音色按 id 在列表里找到 preset.key 本地化，找不到用服务端名字；认不出 → 「服务端自己的音色」）；
 *   unreported；名字缺省 = 跟随模型设置的说法；
 * - 对话页 Alert：会话进行中（持有或跟随）且需要提示才出，带「音色设置」；会话已结束 / ok 不出。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStateMessage, VoiceInfo } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
  };
});

import { SessionVoiceNotice, SessionVoiceNoticeView } from '../src/components/chat/SessionVoiceNotice';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { sessionVoiceAlertOf, sessionVoiceNoticeText, takeSessionVoiceAlert } from '../src/store/sessionVoice';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { VOICES_QUERY_KEY, VOICE_DEFAULT_ID } from '../src/utils/voiceLibrary';
import { seedStore } from './helpers/ssrStore';
import { PRESET_VOICES } from './helpers/voiceFixtures';

const zh = getMessages('zh-CN').voices;
const en = getMessages('en').voices;
const MINE: VoiceInfo = { id: 'v_0123456789abcdef', name: '小王', source: 'record', builtin: false, durationSec: 7, sha256: 'x', createdAt: 1, updatedAt: 1 };

describe('需要提示的结果与 toast 去重', () => {
  it('只有 replaced / unreported', () => {
    expect(sessionVoiceAlertOf(undefined)).toBeUndefined();
    expect(sessionVoiceAlertOf({})).toBeUndefined();
    expect(sessionVoiceAlertOf({ check: 'ok' })).toBeUndefined();
    expect(sessionVoiceAlertOf({ check: 'replaced' })).toBe('replaced');
    expect(sessionVoiceAlertOf({ check: 'unreported' })).toBe('unreported');
  });

  it('同场同结果只弹一次；换结果 / 换会话再弹；ok 不弹', () => {
    const seen = new Set<string>();
    const frame = (sessionId: string, check?: 'ok' | 'replaced' | 'unreported') => ({ sessionId, voice: { id: MINE.id, ...(check !== undefined ? { check } : {}) } });
    expect(takeSessionVoiceAlert(seen, frame('s1'))).toBeUndefined();
    expect(takeSessionVoiceAlert(seen, frame('s1', 'ok'))).toBeUndefined();
    expect(takeSessionVoiceAlert(seen, frame('s1', 'replaced'))).toBe('replaced');
    expect(takeSessionVoiceAlert(seen, frame('s1', 'replaced'))).toBeUndefined();
    expect(takeSessionVoiceAlert(seen, frame('s1', 'unreported'))).toBe('unreported');
    expect(takeSessionVoiceAlert(seen, frame('s1', 'replaced'))).toBeUndefined();
    expect(takeSessionVoiceAlert(seen, frame('s2', 'replaced'))).toBe('replaced');
    // 没有会话号时按开始时刻区分
    expect(takeSessionVoiceAlert(seen, { startedAt: 5, voice: { id: '', check: 'unreported' } })).toBe('unreported');
    expect(takeSessionVoiceAlert(seen, { startedAt: 5, voice: { id: '', check: 'unreported' } })).toBeUndefined();
  });
});

describe('提示文案', () => {
  it('replaced：实际是预置音色 → 按 preset.key 本地化（与设置 / 开始页同一个函数）', () => {
    const library = [...PRESET_VOICES, MINE];
    const actual = { id: VOICE_DEFAULT_ID, name: '默认 · 温柔女声', builtin: true };
    const text = sessionVoiceNoticeText({ id: MINE.id, name: '小王', check: 'replaced', actual }, library, zh);
    expect(text).toBe('这个模型服务没有用你选的音色「小王」，换成了「默认 · 温柔女声」。可能是服务端没有开放自定义音色：可以换一个模型服务，或在 设置 › 音色 改回默认音色。');
    const english = sessionVoiceNoticeText({ id: MINE.id, name: '小王', check: 'replaced', actual }, library, en);
    expect(english).toContain('"Default · Gentle female"');
    expect(english).not.toContain('温柔女声');
    // 选的是预置音色，被换成了另一个预置音色
    const preset = sessionVoiceNoticeText({ id: PRESET_VOICES[3]!.id, name: '青年男声', builtin: true, check: 'replaced', actual: { id: PRESET_VOICES[5]!.id, name: '英式女声', builtin: true } }, library, en);
    expect(preset).toContain('"Young male"');
    expect(preset).toContain('"British female"');
    // 列表还没到：预置音色只能用服务端名字
    expect(sessionVoiceNoticeText({ id: PRESET_VOICES[3]!.id, name: '青年男声', builtin: true, check: 'unreported' }, undefined, en)).toContain('"青年男声"');
  });

  it('replaced：认不出实际音色 → 「服务端自己的音色」；实际是库里的音色 → 它的名字', () => {
    expect(sessionVoiceNoticeText({ id: VOICE_DEFAULT_ID, builtin: true, name: '默认 · 温柔女声', check: 'replaced' }, [], zh)).toBe(
      '这个模型服务没有用你选的音色「默认 · 温柔女声」，换成了服务端自己的音色。可能是服务端没有开放自定义音色：可以换一个模型服务，或在 设置 › 音色 改回默认音色。',
    );
    expect(sessionVoiceNoticeText({ id: VOICE_DEFAULT_ID, builtin: true, check: 'replaced', actual: { id: MINE.id, name: '旧名', builtin: false } }, [MINE], zh)).toContain('换成了「小王」');
  });

  it('unreported；名字缺省用「跟随模型设置」的说法；ok 没有文案', () => {
    expect(sessionVoiceNoticeText({ id: MINE.id, name: '小王', check: 'unreported' }, undefined, zh)).toBe('这个模型服务没有确认用的是哪个音色，选的「小王」可能没有生效。');
    expect(sessionVoiceNoticeText({ id: '', check: 'unreported' }, undefined, zh)).toBe('这个模型服务没有确认用的是哪个音色，选的「跟随模型设置」可能没有生效。');
    expect(sessionVoiceNoticeText({ id: MINE.id, check: 'ok' }, [MINE], zh)).toBeUndefined();
  });
});

describe('对话页提示', () => {
  const session = (voice: SessionStateMessage['voice'], active = true): SessionStateMessage => ({ type: 'session.state', active, sessionId: 's1', startedAt: 1, ...(voice !== undefined ? { voice } : {}) }) as SessionStateMessage;

  function render(): string {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(VOICES_QUERY_KEY, [MINE]);
    return renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <SessionVoiceNotice />
      </QueryClientProvider>,
    );
  }

  beforeEach(() => {
    seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
    seedStore(useInteractionSessionStore, { status: 'connected', followed: null, session: null });
  });

  it('视图：可关闭的 warning + 「音色设置」', () => {
    const html = renderToStaticMarkup(<SessionVoiceNoticeView alert="replaced" text="X" words={zh} onClose={() => undefined} onOpenSettings={() => undefined} />);
    expect(html).toContain('cpm-session-voice-notice');
    expect(html).toContain('data-check="replaced"');
    expect(html).toContain('data-action="voice-settings"');
    expect(html).toContain('ant-alert-close-icon');
  });

  it('会话进行中且 replaced / unreported 才出；ok / 已结束 / 空闲不出', () => {
    seedStore(useInteractionSessionStore, { session: session({ id: MINE.id, name: '小王', check: 'unreported' }) });
    expect(render()).toContain('data-check="unreported"');
    seedStore(useInteractionSessionStore, { session: session({ id: MINE.id, name: '小王', check: 'replaced' }) });
    expect(render()).toContain('换成了服务端自己的音色');
    seedStore(useInteractionSessionStore, { session: session({ id: MINE.id, check: 'ok' }) });
    expect(render()).toBe('');
    seedStore(useInteractionSessionStore, { session: session({ id: MINE.id, check: 'replaced' }, false) });
    expect(render()).toBe('');
    seedStore(useInteractionSessionStore, { status: 'idle', session: session({ id: MINE.id, check: 'replaced' }) });
    expect(render()).toBe('');
  });

  it('跟随窗口（本窗口空闲、在跟随）也看得到', () => {
    seedStore(useInteractionSessionStore, { status: 'idle', followed: { wireSessionId: 'interaction-1', sessionId: 's1', synced: true }, session: session({ id: MINE.id, check: 'unreported' }) });
    expect(render()).toContain('cpm-session-voice-notice');
  });
});
