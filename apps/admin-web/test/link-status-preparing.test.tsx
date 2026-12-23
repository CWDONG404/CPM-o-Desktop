/**
 * 「模型准备中」这一档（session.state.backendPhase=preparing：worker 已分配、语音模型还在建会话——
 * semantic-v5 的 init 要预填 system，实测十几到二十几秒）：
 * - 状态条（problemsOnly 也渲染）：转圈 + 「模型准备中…」+ 一句说明（这期间能结束会话）；
 * - 语音栏的开口闸 voiceControlsReady：preparing / queued 一律不给，ready 或老服务端不报这项时照常给；
 *   会话切换（switching）与会话已结束（active=false）继续沿用原来的 inputPaused 判定；
 * - 准备中时所有会话控件都不可用：外面的逐个核对，收进「⋯」更多的屏幕共享 / 屏幕 + 摄像头同样不可用，只有「结束会话」照常。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记（同 link-status-tls.test.tsx）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionStateMessage } from '@cpmo/protocol';

// 本仓前端测试没有 DOM：store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', search: '' },
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
  };
});

import { LinkStatusBar } from '../src/components/workspace/LinkStatusBar';
import { VoiceBar, voiceBarMoreItems } from '../src/components/chat/VoiceBar';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { deriveVoiceLink, voiceControlsReady } from '../src/store/voiceLink';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const ENDPOINT = 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio';
const m = getMessages('zh-CN');

function state(overrides: Partial<SessionStateMessage> = {}): SessionStateMessage {
  return { type: 'session.state', active: true, muted: false, backendPhase: 'preparing', ...overrides };
}

function renderBar(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'o5-adapter'], {
    namespace: 'o5-adapter',
    label: '语音模型',
    fields: [
      { key: 'backendWsUrl', value: ENDPOINT },
      { key: 'dialect', value: 'semantic-v5' },
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <LinkStatusBar problemsOnly />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'connected', session: state(), followed: null, delegations: [], rotation: null });
});

describe('模型准备中的状态条', () => {
  it('preparing：problemsOnly 也渲染，带转圈标记、标题与说明', () => {
    const html = renderBar();
    expect(html).toContain('data-model-preparing');
    expect(html).toContain(m.shell.voiceLink.label.preparing);
    expect(html).toContain(m.shell.linkStatus.preparingHint);
  });

  it('就绪之后这条消失（problemsOnly 不占位）', () => {
    seedStore(useInteractionSessionStore, { status: 'connected', session: state({ backendPhase: 'ready' }) });
    expect(renderBar()).toBe('');
  });

  it('deriveVoiceLink 把 preparing 归到 connecting/phase=preparing', () => {
    const link = deriveVoiceLink({ configLoaded: true, backendWsUrl: ENDPOINT, dialect: 'semantic-v5', status: 'connected', session: state() });
    expect(link).toMatchObject({ state: 'connecting', phase: 'preparing' });
  });
});

describe('语音栏开口闸 voiceControlsReady', () => {
  it('真值表：只有连上且模型侧就绪才给（老服务端不报 backendPhase 时照常给）', () => {
    expect(voiceControlsReady({ status: 'connected', inputPaused: false })).toBe(true);
    expect(voiceControlsReady({ status: 'connected', inputPaused: false, backendPhase: 'ready' })).toBe(true);
    expect(voiceControlsReady({ status: 'connected', inputPaused: false, backendPhase: 'preparing' })).toBe(false);
    expect(voiceControlsReady({ status: 'connected', inputPaused: false, backendPhase: 'queued' })).toBe(false);
    // 会话切换 / 会话已结束：沿用原有的 inputPaused
    expect(voiceControlsReady({ status: 'connected', inputPaused: true, backendPhase: 'ready' })).toBe(false);
    expect(voiceControlsReady({ status: 'connecting', inputPaused: false, backendPhase: 'ready' })).toBe(false);
    expect(voiceControlsReady({ status: 'idle', inputPaused: false })).toBe(false);
  });
});

describe('语音栏（准备中 vs 就绪）', () => {
  const t = m.chat.voiceBar;
  const DISABLED = /\sdisabled(=""|\s|>)/;
  /** 第一个按钮文字 / aria-label 含 text 的按钮的开标签。 */
  const buttonTag = (html: string, text: string): string => {
    const part = html.split('<button').slice(1).find((chunk) => chunk.slice(0, chunk.indexOf('</button>')).includes(text));
    expect(part, text).toBeDefined();
    return `<button${(part ?? '').slice(0, (part ?? '').indexOf('>') + 1)}`;
  };
  const render = (): string =>
    renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <VoiceBar onEndSession={() => undefined} textChannel />
        </MemoryRouter>
      </QueryClientProvider>,
    );

  it('准备中：麦克风 / 摄像头 / 打断 / 文字 / 图片 /「⋯」更多（连同收在里面的屏幕共享、屏幕 + 摄像头）全禁，「结束会话」照常可用；就绪后解禁', () => {
    seedStore(useInteractionSessionStore, { status: 'connected', session: state(), units: [], delegations: [] });
    const preparing = render();
    // 「结束会话」始终可用
    expect(buttonTag(preparing, t.endSession)).not.toMatch(DISABLED);
    // 外面的每个会话控件都禁用，输入框占位换成「准备中」
    for (const label of [`aria-label="${t.mute}"`, `aria-label="${t.camera}"`, t.interrupt, `aria-label="${t.image.upload}"`, `aria-label="${t.more}"`]) {
      expect(buttonTag(preparing, label), label).toMatch(DISABLED);
    }
    expect(preparing.match(new RegExp(`<input[^>]*aria-label="${t.textInput}"[^>]*>`))?.[0]).toMatch(DISABLED);
    expect(preparing).toContain(t.textPreparing);
    // 「⋯」里的次要控件同样不可用（菜单项由 voiceBarMoreItems 生成，更多按钮上挂着它的结构）
    expect(buttonTag(preparing, `aria-label="${t.more}"`)).toContain('data-menu-disabled="screen screenCamera"');
    expect(voiceBarMoreItems({ modelReady: false, videoSource: null }, t).every((item) => item !== null && 'disabled' in item && item.disabled === true)).toBe(true);

    seedStore(useInteractionSessionStore, { status: 'connected', session: state({ backendPhase: 'ready' }), units: [], delegations: [] });
    const ready = render();
    expect(ready).not.toContain(t.textPreparing);
    for (const label of [`aria-label="${t.mute}"`, `aria-label="${t.camera}"`, t.interrupt, `aria-label="${t.image.upload}"`, `aria-label="${t.more}"`]) {
      expect(buttonTag(ready, label), label).not.toMatch(DISABLED);
    }
    expect(buttonTag(ready, `aria-label="${t.more}"`)).toContain('data-menu-disabled=""');
  });
});

describe('语音栏「⋯」更多菜单', () => {
  const t = m.chat.voiceBar;
  it('unit 条默认可见（单行脉搏条）；左侧说明入口已改为信息图标（aria-label 为「最近 60 秒 · 每格一个 unit」，悬停 / 聚焦看说明与泳道图例）', () => {
    seedStore(useInteractionSessionStore, { status: 'connected', session: state({ backendPhase: 'ready' }), units: [{ type: 'unit.tick', unitIndex: 3, lane: 'speak', ts: 1_700_000_000_000 }], delegations: [] });
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <MemoryRouter>
          <VoiceBar onEndSession={() => undefined} textChannel />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain(`aria-label="${m.chat.unitTimeline.singleAria(60)}"`);
    expect(html).toContain(`aria-label="${t.recentWindow}"`);
    expect(html).toContain('cpm-unit-legend-entry');
    expect(html).toContain(t.beat(3, t.lanes.speak));
  });

  it('收着共享屏幕与屏幕 + 摄像头；正开着的那一项换成「停止…」', () => {
    const labels = (videoSource: string | null): unknown[] => voiceBarMoreItems({ modelReady: true, videoSource }, t).map((item) => (item !== null && 'label' in item ? item.label : undefined));
    expect(labels(null)).toEqual([t.shareScreen, t.shareScreenWithCamera]);
    expect(labels('screen')).toEqual([t.stopScreenShare, t.shareScreenWithCamera]);
    expect(labels('screen_camera')).toEqual([t.shareScreen, t.stopScreenWithCamera]);
  });
});
