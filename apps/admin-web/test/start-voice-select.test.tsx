/**
 * 开始页「音色」（components/start/StartVoiceSelect + StartPage 摘要行）：
 * - 会话选项面板里「语种」之后一行「音色」，标「全局」（写 o5-adapter.voice，等于改 设置 › 音色）；
 * - semantic-v4：下拉可用、显示当前音色名；GPT-Live / semantic-v3：下拉禁用（外层带悬停说明）；配置文件锁定同样禁用；
 * - 下拉选项分组：跟随模型设置 / 预置音色 / 我的音色（预置名字按当前语言）；
 * - 摘要行：选了具体音色时带音色名（预置音色按 preset.key 出当前语言），跟随模型设置 / 协议用不上时不出。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { VoiceInfo } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const bag = new Map<string, string>();
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1:46300', hostname: '127.0.0.1', search: '' },
    localStorage: {
      getItem: (key: string) => bag.get(key) ?? null,
      setItem: (key: string, value: string) => void bag.set(key, value),
      removeItem: (key: string) => void bag.delete(key),
    },
  };
});

import StartPage from '../src/pages/StartPage';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { useStartOptions } from '../src/store/startOptions';
import { useSessionPrefs } from '../src/store/sessionPrefs';
import { useNewSessionGroup } from '../src/store/newSessionGroup';
import { DEFAULT_SESSION_GROUP_ID } from '../src/api/sessions';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { VOICES_QUERY_KEY, VOICE_DEFAULT_ID } from '../src/utils/voiceLibrary';
import { seedStore } from './helpers/ssrStore';
import { PRESET_VOICES } from './helpers/voiceFixtures';

const zh = getMessages('zh-CN');
const MINE: VoiceInfo = { id: 'v_0123456789abcdef', name: '小王', source: 'record', builtin: false, durationSec: 7, sha256: 'x', createdAt: 1, updatedAt: 1 };

interface RenderOptions {
  dialect: string;
  voice: string;
  locked?: boolean;
  open?: boolean;
}

function render({ dialect, voice, locked = false, open = true }: RenderOptions): string {
  seedStore(useStartOptions, { open });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'o5-adapter'], {
    namespace: 'o5-adapter',
    label: 'Voice',
    version: 1,
    fields: [
      { key: 'dialect', kind: 'enum', value: dialect, defaultValue: 'semantic-v3', enumOptions: ['semantic-v3', 'semantic-v4', 'realtime-plain', 'gpt-live'], uiHint: { label: 'dialect', tier: 'common' } },
      { key: 'voice', kind: 'string', value: voice, defaultValue: '', ...(locked ? { source: 'file', sourceFile: '/c.json' } : { source: 'db' }), uiHint: { label: '音色', tier: 'advanced' } },
    ],
  });
  client.setQueryData(VOICES_QUERY_KEY, [...PRESET_VOICES, MINE]);
  client.setQueryData(PRECHECK_QUERY_KEY, { items: [] });
  client.setQueryData(['memory'], { l1: [], l2: [] });
  client.setQueryData(['tasks'], []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={['/']}>
        <StartPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const textOf = (html: string): string => html.replace(/<[^>]+>/g, '');
const summaryOf = (html: string): string => textOf(html.match(/<span class="cpm-start-summary-text"[^>]*>(.*?)<\/span>/)?.[1] ?? '');

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'idle', session: null });
  seedStore(useSessionPrefs, { text: true, video: false, fc: true, memoryNamespace: 'default', muteOnConnect: false, shareFullTextWithBackground: true, promptLanguage: 'auto' });
  seedStore(useNewSessionGroup, { groupId: DEFAULT_SESSION_GROUP_ID });
});

describe('会话选项里的「音色」行', () => {
  it('排在语种之后，标「全局」+ 悬停说明；v4 下可用、显示当前音色名', () => {
    const html = render({ dialect: 'semantic-v4', voice: MINE.id });
    expect(html.indexOf('cpm-start-language')).toBeGreaterThan(-1);
    expect(html.indexOf('cpm-start-voice')).toBeGreaterThan(html.indexOf('cpm-start-language'));
    expect(html).toContain('cpm-start-voice-global');
    expect(textOf(html)).toContain(zh.voices.start.label);
    expect(html).not.toContain('cpm-start-voice-blocked');
    const select = html.slice(html.indexOf('cpm-start-voice'));
    expect(select).not.toMatch(/^[^>]*ant-select-disabled/);
    expect(textOf(select)).toContain('小王');
  });

  it('GPT-Live / semantic-v3：下拉禁用（外层挂悬停说明）', () => {
    for (const dialect of ['gpt-live', 'semantic-v3']) {
      const html = render({ dialect, voice: '' });
      expect(html, dialect).toContain('cpm-start-voice-blocked');
      expect(html, dialect).toMatch(/class="[^"]*cpm-start-voice[^"]*ant-select-disabled|class="[^"]*ant-select-disabled[^"]*cpm-start-voice/);
    }
  });

  it('配置文件锁定：同样禁用', () => {
    expect(render({ dialect: 'semantic-v4', voice: '', locked: true })).toContain('cpm-start-voice-blocked');
  });
});

describe('摘要行', () => {
  it('选了用户音色 / 预置音色时带名字（预置按当前语言）', () => {
    expect(summaryOf(render({ dialect: 'semantic-v4', voice: MINE.id, open: false }))).toMatch(/ · 小王$/);
    expect(summaryOf(render({ dialect: 'semantic-v4', voice: VOICE_DEFAULT_ID, open: false }))).toMatch(/ · 默认 · 温柔女声$/);
    expect(summaryOf(render({ dialect: 'semantic-v4', voice: PRESET_VOICES[4]!.id, open: false }))).toMatch(/ · 低沉男声$/);
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    expect(summaryOf(render({ dialect: 'semantic-v4', voice: PRESET_VOICES[4]!.id, open: false }))).toMatch(/ · Deep male$/);
  });
  it('跟随模型设置 / 协议用不上时不出', () => {
    expect(summaryOf(render({ dialect: 'semantic-v4', voice: '', open: false }))).not.toContain('跟随模型设置');
    expect(summaryOf(render({ dialect: 'gpt-live', voice: MINE.id, open: false }))).not.toContain('小王');
  });
});

describe('开始页「管理音色…」', () => {
  it('先收起下拉再开设置的「音色」分组（不然下拉浮层盖在设置弹窗上）', async () => {
    const { openVoiceManager } = await import('../src/components/start/StartVoiceSelect');
    const calls: string[] = [];
    openVoiceManager(() => calls.push('close'), (target) => calls.push(`open:${target}`));
    expect(calls).toEqual(['close', 'open:/settings?g=voice']);
  });
});
