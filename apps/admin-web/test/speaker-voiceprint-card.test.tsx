/**
 * 声纹录入卡（设置 › 权限与安全 › 声纹锁 · 「我的声纹」）静态渲染单测：
 * - 缓存里预置 /speaker-lock/status（不发请求、不碰麦克风），按 voiceprint 与模型就绪态断言头部 Tag / 摘要 / 主动作 / 提示；
 * - 未录入 → 说明 + 开始录音；已录入 → 摘要（秒 · 时间）+ 重新录音 + 删除；维度不符 → 已失效；模型未就绪 → 开始录音禁用 + 去上方下载/修复。
 * 录音 / 停止 / 提交是命令式（需真麦克风），不在静态渲染里覆盖，只保证卡在麦克风不可用 / SSR 下能安全渲染。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

// Popconfirm 的弹层走 portal，静态渲染只保留触发子节点；替身直接渲染 children 以便断言「删除」按钮。
vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  const Popconfirm = (props: { children?: React.ReactNode }) => React.createElement('span', { 'data-popconfirm': '1' }, props.children);
  return { ...actual, Popconfirm };
});

import { SPEAKER_LOCK_STATUS_QUERY_KEY } from '../src/hooks/useSpeakerLockModel';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { SpeakerVoiceprintCard, formatVoiceprintTime } from '../src/components/settings/SpeakerVoiceprintCard';
import type { SpeakerLockModelInfo, SpeakerLockStatus, SpeakerLockVoiceprintInfo } from '../src/types/api';

const m = getMessages(useLocaleStore.getState().locale);
const t = m.settings.speakerLock.voiceprint;
const SIZE = 28_281_138;

function status(patch: Partial<SpeakerLockStatus> = {}, voiceprint: Partial<SpeakerLockVoiceprintInfo> = {}, model: Partial<SpeakerLockModelInfo> = {}): SpeakerLockStatus {
  const mergedModel: SpeakerLockModelInfo = {
    id: '3dspeaker_speech_campplus_sv_zh-cn_16k-common',
    label: '3D-Speaker CAM++',
    sizeBytes: SIZE,
    dim: 192,
    sampleRateHz: 16_000,
    language: 'zh-CN',
    path: '/Users/me/.cpm-harness/models/speaker/model.onnx',
    modelsDir: '/Users/me/.cpm-harness/models/speaker',
    customDir: false,
    state: 'installed',
    download: { phase: 'idle', receivedBytes: 0, totalBytes: SIZE },
    ...model,
  };
  return {
    enabled: true,
    mode: 'enforce',
    effective: false,
    model: mergedModel,
    modelPath: mergedModel.path,
    modelInstalled: mergedModel.state === 'installed',
    engine: { state: 'ready' },
    voiceprint: { enrolled: false, enrolledSec: 0, dim: 0, updatedAt: 0, ...voiceprint },
    activeSessions: 0,
    autoDownload: true,
    ...patch,
  };
}

function render(value: SpeakerLockStatus): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(SPEAKER_LOCK_STATUS_QUERY_KEY, value);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SpeakerVoiceprintCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const text = (html: string): string => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

describe('声纹录入卡 · 渲染', () => {
  it('未录入 + 模型就绪：未录入 Tag + 说明 + 开始录音', () => {
    const html = render(status());
    expect(html).toContain('data-enrolled="0"');
    expect(html).toContain('data-action="start"');
    expect(text(html)).toContain(t.notEnrolledTag);
    expect(text(html)).toContain(t.intro);
  });

  it('已录入：已录入 Tag + 摘要（约 N 秒 · 录于 时间）+ 重新录音 + 删除', () => {
    const when = 1_730_000_000_000;
    const html = render(status({}, { enrolled: true, enrolledSec: 6, dim: 192, updatedAt: when }));
    expect(html).toContain('data-enrolled="1"');
    expect(text(html)).toContain(t.enrolledTag);
    expect(text(html)).toContain(t.enrolled(6, formatVoiceprintTime(when)));
    expect(html).toContain('data-action="reRecord"');
    expect(html).toContain('data-action="remove"');
  });

  it('维度与当前模型不符：已失效 Tag + 提示重录', () => {
    const html = render(status({}, { enrolled: true, enrolledSec: 6, dim: 512, updatedAt: 1 }));
    expect(text(html)).toContain(t.staleTag);
    expect(text(html)).toContain(t.stale);
  });

  it('模型未就绪（未安装）：开始录音禁用 + 提示去上方下载 / 修复', () => {
    const html = render(status({}, {}, { state: 'missing' }));
    expect(html).toContain('data-action="start"');
    expect(html).toContain('disabled');
    expect(text(html)).toContain(t.modelNotReady);
  });

  it('引擎加载失败：同样算未就绪', () => {
    const html = render(status({ engine: { state: 'failed', detail: 'x' } }));
    expect(text(html)).toContain(t.modelNotReady);
  });
});
