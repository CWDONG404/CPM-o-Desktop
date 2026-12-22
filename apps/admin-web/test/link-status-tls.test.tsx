/**
 * 会话连接失败的原因是证书问题（自签 / 内网 CA；端点级设置的设计说明 §6 前端部分）：
 * - 判定 isTlsCertificateProblem：Node 证书类原文（self-signed / certificate / SELF_SIGNED 码）与 core 中文指路句（证书）都认，别的连接失败不认；
 * - voiceLinkCertProblem / voiceLinkSettingsPath：failed + 证书原因 → /settings?ns=o5-adapter&field=tlsInsecureSkipVerify（O5_TLS_SETTINGS_PATH），
 *   设置页能解析回同一个字段、落到二级「高级设置」；其余 failed → 端点字段；unconfigured + errorField 照旧深链到那个字段；
 * - 状态条：证书原因时「看详情」换成「去设置」（data-action=tls-settings），别的失败照旧「看详情」。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记（同 link-status-error-field.test.tsx）。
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
import { isTlsCertificateProblem } from '../src/components/settings/models/voiceProviders';
import { buildSettingsSections, fieldPlacementOf, parseSettingsQuery, resolveSettingsTarget } from '../src/components/settings/settingsSections';
import { useInteractionSessionStore } from '../src/store/interactionSession';
import { O5_SETTINGS_PATH, O5_TLS_SETTINGS_PATH, deriveVoiceLink, voiceLinkCertProblem, voiceLinkSettingsPath } from '../src/store/voiceLink';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const ENDPOINT = 'wss://203.0.113.10:7029/e/demo-128k-300step/v1/realtime?mode=audio';
/** core interaction-bridge 首连失败带证书指路时的原文形状。 */
const CERT_ERROR = '连不上语音模型：self-signed certificate（这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」…）';
const m = getMessages('zh-CN');

function failed(error: string): SessionStateMessage {
  return { type: 'session.state', active: false, muted: false, errorKind: 'closed', error };
}

function renderBar(): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'o5-adapter'], { namespace: 'o5-adapter', label: '语音模型', fields: [{ key: 'backendWsUrl', value: ENDPOINT }, { key: 'dialect', value: 'semantic-v4' }] });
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
  seedStore(useInteractionSessionStore, { status: 'connected', session: failed(CERT_ERROR), followed: null, delegations: [], rotation: null });
});

describe('证书问题判定', () => {
  it('Node 原文 / 错误码 / core 中文指路都认；别的连接失败不认', () => {
    for (const text of ['self-signed certificate', 'self signed certificate in certificate chain', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'unable to verify the first certificate', 'certificate has expired', '这是自签证书：…']) {
      expect(isTlsCertificateProblem(text), text).toBe(true);
    }
    for (const text of ['ECONNREFUSED', 'Unexpected server response: 503', '握手超时', '', undefined]) expect(isTlsCertificateProblem(text), String(text)).toBe(false);
  });
});

describe('「去设置」深链', () => {
  it('failed + 证书原因 → 「跳过 TLS 证书校验」开关；设置页解析回同一字段、模型组的面落二级「高级设置」', () => {
    const link = deriveVoiceLink({ configLoaded: true, backendWsUrl: ENDPOINT, dialect: 'semantic-v4', status: 'connected', session: failed(CERT_ERROR) });
    expect(link.state).toBe('failed');
    expect(voiceLinkCertProblem(link)).toBe(true);
    expect(voiceLinkSettingsPath(link)).toBe(O5_TLS_SETTINGS_PATH);
    expect(O5_TLS_SETTINGS_PATH).toBe('/settings?ns=o5-adapter&field=tlsInsecureSkipVerify');
    const query = parseSettingsQuery(O5_TLS_SETTINGS_PATH);
    expect(query).toEqual({ ns: 'o5-adapter', field: 'tlsInsecureSkipVerify' });
    const registry = [{ namespace: 'o5-adapter', label: '语音模型', version: 1, fields: [{ key: 'tlsInsecureSkipVerify', kind: 'boolean' as const, defaultValue: false, value: false, uiHint: { label: '跳过 TLS 证书校验', tier: 'advanced' as const } }] }];
    const target = resolveSettingsTarget(query, buildSettingsSections(registry, m.settings));
    expect(target).toMatchObject({ namespace: 'o5-adapter', field: 'tlsInsecureSkipVerify' });
    expect(fieldPlacementOf(registry[0], 'o5-adapter', 'tlsInsecureSkipVerify')).toBe('advanced');
  });
  it('别的 failed → 端点字段；unconfigured + errorField 照旧深链到那个字段（证书判定只看 failed）', () => {
    expect(voiceLinkSettingsPath({ state: 'failed', reason: '连不上语音模型：ECONNREFUSED' })).toBe(O5_SETTINGS_PATH);
    expect(voiceLinkCertProblem({ state: 'unconfigured', reason: CERT_ERROR })).toBe(false);
    expect(voiceLinkSettingsPath({ state: 'unconfigured', errorField: 'o5-adapter.ttsPromptAudioPath', reason: CERT_ERROR })).toBe('/settings?ns=o5-adapter&field=ttsPromptAudioPath');
  });
});

describe('状态条', () => {
  it('证书原因：「去设置」（data-action=tls-settings）代替「看详情」，仍有「重试」', () => {
    const html = renderBar();
    expect(html).toContain('data-action="tls-settings"');
    expect(html).toContain(m.common.goSettings);
    expect(html).not.toContain('data-action="details"');
    // 「重试」仍在（antd 给两个汉字的按钮中间加空格，按按钮个数看）
    expect((html.match(/<button /g) ?? []).length).toBe(2);
  });
  it('别的连接失败：照旧「看详情」', () => {
    seedStore(useInteractionSessionStore, { session: failed('连不上语音模型：ECONNREFUSED') });
    const html = renderBar();
    expect(html).toContain('data-action="details"');
    expect(html).toContain(m.common.details);
    expect(html).not.toContain('data-action="tls-settings"');
  });
});
