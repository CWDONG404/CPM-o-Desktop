/**
 * 服务端指明出错配置项的「未配置」（session.state.errorKind=unconfigured + errorField，10-13 v4 参考音频读不出来）：
 * - store → link：deriveVoiceLink 把 errorField 与 error 原文带进 link（只在 unconfigured 档；别的档不带）；
 * - 措辞：落在参考音频两个键上 →「参考音频不可用」，别的键 → 笼统「语音模型配置有误」；标签短词「配置有误」；没有 errorField 一律照旧；
 * - 「去设置」深链：errorField=`<命名空间>.<键>` → /settings?ns=<命名空间>&field=<键>；没有 / 形状不对 → 端点字段（O5_SETTINGS_PATH）；
 * - 状态条：标题 = 准确的一句话，说明 = 服务端原文（去掉「语音模型配置有误：」重复前缀），开始页（hideUnconfigured）也显示；
 *   「端点没填」那种在开始页仍不显示（就绪清单承接）。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记（同 queue-notice.test.tsx）。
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
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { LinkStatusBar } from '../src/components/workspace/LinkStatusBar';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import {
  O5_SETTINGS_PATH,
  deriveVoiceLink,
  voiceLinkLabel,
  voiceLinkNeedsAttention,
  voiceLinkReasonPrefixes,
  voiceLinkSettingsPath,
  voiceLinkTag,
  type VoiceLinkInput,
} from '../src/store/voiceLink';
import { parseSettingsQuery } from '../src/components/settings/settingsSections';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const ENDPOINT = 'wss://model.invalid/e/demo/v1/realtime';
const zh = getMessages('zh-CN').shell;
/** core interaction-bridge 预检 init 参考音频失败时的原文形状（`语音模型配置有误：<initAudioProblem>`）。 */
const AUDIO_PROBLEM = 'TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）读不出来：/opt/ref/tts_prompt.wav（ENOENT）';
const AUDIO_ERROR = `语音模型配置有误：${AUDIO_PROBLEM}`;

/** 服务端拒绝开会话（未配置类）的 session.state。 */
function rejected(extra: Partial<SessionStateMessage> = {}): SessionStateMessage {
  return { type: 'session.state', active: false, muted: false, errorKind: 'unconfigured', error: AUDIO_ERROR, errorField: 'o5-adapter.ttsPromptAudioPath', ...extra };
}

function input(partial: Partial<VoiceLinkInput>): VoiceLinkInput {
  return { configLoaded: true, backendWsUrl: ENDPOINT, dialect: 'semantic-v4', status: 'connected', session: null, ...partial };
}

/** 整组件静态渲染（配置读到：端点已填 = 就绪清单那条已过）；endpoint 传空串 = 端点没填。 */
function renderBar(props: React.ComponentProps<typeof LinkStatusBar>, endpoint = ENDPOINT): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'o5-adapter'], {
    namespace: 'o5-adapter',
    label: '语音模型',
    fields: [
      { key: 'backendWsUrl', value: endpoint },
      { key: 'dialect', value: 'semantic-v4' },
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <LinkStatusBar {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 开始页的用法（StartPage：problemsOnly hideUnconfigured compact）。 */
const START_PAGE = { problemsOnly: true, hideUnconfigured: true, compact: true } as const;

beforeEach(() => {
  // 措辞按基准语言断言：纯函数读当前语言、组件静态渲染读初始语言，两边都钉住
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useInteractionSessionStore, { status: 'connected', session: rejected(), followed: null, delegations: [], rotation: null });
});

describe('store → link（deriveVoiceLink）', () => {
  it('unconfigured + errorField：link 带 errorField 与原因原文，仍算需要处理', () => {
    const link = deriveVoiceLink(input({ session: rejected() }));
    expect(link).toMatchObject({ state: 'unconfigured', errorKind: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath', reason: AUDIO_ERROR, endpointConfigured: true });
    expect(voiceLinkNeedsAttention(link.state)).toBe(true);
  });

  it('没有 errorField / 空串：与改动前完全一样（不带 errorField 键）', () => {
    const plain = deriveVoiceLink(input({ session: rejected({ errorField: undefined, error: '语音模型未配置：请在「设置 › 模型与端点 › 前台语音模型」填写模型端点…' }) }));
    expect(plain.state).toBe('unconfigured');
    expect(plain).not.toHaveProperty('errorField');
    expect(deriveVoiceLink(input({ session: rejected({ errorField: '' }) }))).not.toHaveProperty('errorField');
  });

  it('errorField 只在 unconfigured 档有意义：连接失败档不带；空闲（无会话）也不带', () => {
    const failed = deriveVoiceLink(input({ session: rejected({ errorKind: 'closed', error: '与语音模型的连接已断开：1006' }) }));
    expect(failed.state).toBe('failed');
    expect(failed).not.toHaveProperty('errorField');
    // 端点描述的后缀措辞是「协议」（shell.voiceLink.dialect；运行键名仍叫 dialect）
    expect(deriveVoiceLink(input({ status: 'idle', session: rejected() }))).toEqual({ state: 'ready', endpointConfigured: true, target: `${ENDPOINT}（协议 semantic-v4）` });
  });
});

describe('措辞与深链', () => {
  it('参考音频两个键 →「参考音频不可用」；别的键 →「语音模型配置有误」；标签短词「配置有误」', () => {
    const tts = deriveVoiceLink(input({ session: rejected() }));
    const systemRef = deriveVoiceLink(input({ session: rejected({ errorField: 'o5-adapter.systemRefAudioPath' }) }));
    const other = deriveVoiceLink(input({ session: rejected({ errorField: 'o5-adapter.decodingPolicy' }) }));
    expect(voiceLinkLabel(tts)).toBe('参考音频不可用');
    expect(voiceLinkLabel(systemRef)).toBe('参考音频不可用');
    expect(voiceLinkLabel(other)).toBe('语音模型配置有误');
    expect(voiceLinkTag(tts.state, tts)).toEqual({ text: '配置有误', color: 'gold' });
    // 没有 errorField：照旧
    expect(voiceLinkLabel({ state: 'unconfigured' })).toBe('语音模型未配置');
    expect(voiceLinkTag('unconfigured')).toEqual({ text: '未配置', color: 'gold' });
  });

  it('「去设置」：errorField → /settings?ns=&field= 深链（设置页能解析回同一个字段）；没有 / 形状不对 / 非 unconfigured → 端点字段', () => {
    const path = voiceLinkSettingsPath({ state: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath' });
    expect(path).toBe('/settings?ns=o5-adapter&field=ttsPromptAudioPath');
    expect(parseSettingsQuery(path)).toEqual({ ns: 'o5-adapter', field: 'ttsPromptAudioPath' });
    expect(voiceLinkSettingsPath({ state: 'unconfigured', errorField: 'o5-adapter.systemRefAudioPath' })).toBe('/settings?ns=o5-adapter&field=systemRefAudioPath');
    expect(voiceLinkSettingsPath({ state: 'unconfigured' })).toBe(O5_SETTINGS_PATH);
    expect(O5_SETTINGS_PATH).toBe('/settings?ns=o5-adapter&field=backendWsUrl');
    for (const malformed of ['ttsPromptAudioPath', '.ttsPromptAudioPath', 'o5-adapter.']) {
      expect(voiceLinkSettingsPath({ state: 'unconfigured', errorField: malformed })).toBe(O5_SETTINGS_PATH);
    }
    expect(voiceLinkSettingsPath({ state: 'failed', errorField: 'o5-adapter.ttsPromptAudioPath' })).toBe(O5_SETTINGS_PATH);
  });

  it('说明去重前缀：标题（当前语言 + 基准语言）之外，带 errorField 时也认服务端固定的「语音模型配置有误」', () => {
    const tts = deriveVoiceLink(input({ session: rejected() }));
    expect(voiceLinkReasonPrefixes(tts)).toEqual(['参考音频不可用', '语音模型配置有误']);
    expect(voiceLinkReasonPrefixes({ state: 'unconfigured' })).toEqual(['语音模型未配置']);
    useLocaleStore.getState().setPreference('en');
    try {
      expect(voiceLinkReasonPrefixes(tts)).toEqual(['Reference audio unavailable', '参考音频不可用', 'Voice model misconfigured', '语音模型配置有误']);
    } finally {
      useLocaleStore.getState().setPreference('zh-CN');
    }
  });
});

describe('状态条（LinkStatusBar）', () => {
  it('开始页（hideUnconfigured）也显示：标题「参考音频不可用」、说明是服务端原文（去掉重复前缀）、有「去设置」，不再叫人填端点', () => {
    const html = renderBar(START_PAGE);
    expect(html).toContain('参考音频不可用');
    expect(html).toContain(AUDIO_PROBLEM);
    expect(html).not.toContain(AUDIO_ERROR);
    expect(html).toContain(getMessages('zh-CN').common.goSettings);
    expect(html).not.toContain(zh.linkStatus.unconfiguredHint);
    expect(html).not.toContain(zh.voiceLink.label.unconfigured);
  });

  it('对话页（problemsOnly）同样显示；别的字段用笼统标题；没给原文时说明用兜底一句', () => {
    expect(renderBar({ problemsOnly: true })).toContain('参考音频不可用');
    seedStore(useInteractionSessionStore, { session: rejected({ errorField: 'o5-adapter.decodingPolicy', error: '语音模型配置有误：decodingPolicy 取值不认识' }) });
    const other = renderBar({ problemsOnly: true });
    expect(other).toContain('语音模型配置有误');
    expect(other).toContain('decodingPolicy 取值不认识');
    seedStore(useInteractionSessionStore, { session: rejected({ error: undefined }) });
    expect(renderBar({ problemsOnly: true })).toContain(zh.linkStatus.misconfiguredHint);
  });

  it('没有 errorField（端点没填）：开始页照旧不显示（就绪清单承接），对话页照旧「语音模型未配置」+ 填端点的说明', () => {
    seedStore(useInteractionSessionStore, { session: rejected({ errorField: undefined, error: '语音模型未配置：请填写模型端点' }) });
    expect(renderBar(START_PAGE)).toBe('');
    const chat = renderBar({ problemsOnly: true });
    expect(chat).toContain(zh.voiceLink.label.unconfigured);
    expect(chat).toContain(zh.linkStatus.unconfiguredHint);
    // 空闲 + 端点留空（本地判定的未配置）：开始页同样不显示
    seedStore(useInteractionSessionStore, { status: 'idle', session: null });
    expect(renderBar(START_PAGE, '')).toBe('');
  });
});
