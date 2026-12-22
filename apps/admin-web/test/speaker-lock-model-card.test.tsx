/**
 * 声纹锁默认模型卡（设置 › 权限与安全 › 声纹锁）：
 * - 纯函数：卡片状态 / 主动作 / 当前效果口径 / 百分比 / 轮询判定；
 * - 静态渲染（缓存里预置 /speaker-lock/status，不发请求）：头部「3D-Speaker CAM++（中文 16k · 192 维 · 27MB）」+ 状态 Tag +
 *   主动作；下载中进度行（含会话中限速）；失败原因 + 重试；体积不符 → 重新下载；路径 + 自动目录说明 / 自定义目录不给按钮；
 *   当前效果一句话（已生效 / 拦截但模型未就绪 → 目前不拦截 / 关闭时不加载、会自动下载的提示）；
 * - 删除走 Popconfirm（替身捕获 onConfirm），确认后调 deleteSpeakerLockModel 并写回缓存；
 * - 声纹锁组把卡挂在配置行上方（lead），高级设置弹窗同一块（NAMESPACE_EXTRAS）。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
  return {
    confirms: [] as Array<{ title: unknown; onConfirm: (() => void) | undefined }>,
    deleteSpeakerLockModel: vi.fn(),
    downloadSpeakerLockModel: vi.fn(),
  };
});

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('antd')>();
  const Popconfirm = (props: { title?: unknown; onConfirm?: () => void; children?: React.ReactNode }) => {
    probe.confirms.push({ title: props.title, onConfirm: props.onConfirm });
    return React.createElement('span', { 'data-popconfirm': '1' }, props.children);
  };
  return { ...actual, Popconfirm };
});

vi.mock('../src/api/admin', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/api/admin')>();
  return { ...actual, deleteSpeakerLockModel: probe.deleteSpeakerLockModel, downloadSpeakerLockModel: probe.downloadSpeakerLockModel };
});

import {
  SPEAKER_LOCK_STATUS_QUERY_KEY,
  speakerLockBusy,
  speakerLockCardState,
  speakerLockDownloadPercent,
  speakerLockEffect,
  speakerLockPrimaryAction,
} from '../src/hooks/useSpeakerLockModel';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { SpeakerLockModelCard, speakerLockEffectText } from '../src/components/settings/SpeakerLockModelCard';
import type { SpeakerLockModelInfo, SpeakerLockStatus } from '../src/types/api';

const m = getMessages(useLocaleStore.getState().locale);
const t = m.settings.speakerLock.modelCard;
const SIZE = 28_281_138;
const PATH = '/Users/me/.cpm-harness/models/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common/model.onnx';

function status(patch: Partial<SpeakerLockStatus> = {}, model: Partial<SpeakerLockModelInfo> = {}): SpeakerLockStatus {
  const merged: SpeakerLockModelInfo = {
    id: '3dspeaker_speech_campplus_sv_zh-cn_16k-common',
    label: '3D-Speaker CAM++',
    sizeBytes: SIZE,
    dim: 192,
    sampleRateHz: 16_000,
    language: 'zh-CN',
    path: PATH,
    modelsDir: '/Users/me/.cpm-harness/models/speaker',
    customDir: false,
    state: 'missing',
    download: { phase: 'idle', receivedBytes: 0, totalBytes: SIZE },
    ...model,
  };
  return {
    enabled: true,
    mode: 'off',
    effective: false,
    unavailable: '声纹锁模式为 off',
    model: merged,
    modelPath: merged.path,
    modelInstalled: merged.state === 'installed',
    engine: { state: 'idle' },
    activeSessions: 0,
    autoDownload: true,
    ...patch,
  };
}

function render(value: SpeakerLockStatus): { html: string; client: QueryClient } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(SPEAKER_LOCK_STATUS_QUERY_KEY, value);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SpeakerLockModelCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { html, client };
}

/** 去掉标签后的纯文本（文案里有引号会被转义，按文本比）。 */
const text = (html: string): string => html.replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#x27;/g, "'").replace(/&amp;/g, '&');

beforeEach(() => {
  probe.confirms.length = 0;
  probe.deleteSpeakerLockModel.mockReset();
  probe.downloadSpeakerLockModel.mockReset();
});

describe('声纹锁模型卡 · 纯函数', () => {
  it('卡片状态 / 主动作', () => {
    expect(speakerLockCardState(status())).toBe('notDownloaded');
    expect(speakerLockPrimaryAction(status())).toBe('download');
    expect(speakerLockCardState(status({}, { state: 'downloading' }))).toBe('downloading');
    expect(speakerLockPrimaryAction(status({}, { state: 'downloading' }))).toBeUndefined();
    expect(speakerLockPrimaryAction(status({}, { state: 'failed' }))).toBe('retry');
    expect(speakerLockPrimaryAction(status({}, { state: 'sizeMismatch' }))).toBe('redownload');
    expect(speakerLockCardState(status({ engine: { state: 'failed', detail: 'x' } }, { state: 'installed' }))).toBe('engineFailed');
    expect(speakerLockPrimaryAction(status({ engine: { state: 'failed' } }, { state: 'installed' }))).toBe('redownload');
    expect(speakerLockCardState(status({}, { state: 'installed' }))).toBe('ready');
    expect(speakerLockPrimaryAction(status({}, { state: 'installed' }))).toBe('remove');
    // 自定义目录：一律没有主动作
    for (const state of ['missing', 'failed', 'sizeMismatch', 'installed'] as const) {
      expect(speakerLockPrimaryAction(status({}, { state, customDir: true }))).toBeUndefined();
    }
  });

  it('当前效果口径 / 百分比 / 轮询', () => {
    expect(speakerLockEffect(status({ enabled: false }))).toBe('disabled');
    expect(speakerLockEffect(status())).toBe('off');
    expect(speakerLockEffect(status({ mode: 'enforce', effective: true }, { state: 'installed' }))).toBe('active');
    expect(speakerLockEffect(status({ mode: 'enforce' }, { state: 'downloading' }))).toBe('pendingDownload');
    expect(speakerLockEffect(status({ mode: 'observe' }, { state: 'failed' }))).toBe('notReady');
    expect(speakerLockEffectText(status({ mode: 'enforce' }), t)).toBe(t.effect.notReady(t.modeShort.enforce, true));
    expect(speakerLockEffectText(status(), t)).toBe(t.effect.off(true));
    expect(speakerLockEffectText(status({}, { state: 'installed' }), t)).toBe(t.effect.off(false));
    expect(speakerLockEffectText(status({ autoDownload: false }), t)).toBe(t.effect.off(false));
    const half = status({}, { state: 'downloading', download: { phase: 'downloading', receivedBytes: SIZE / 2, totalBytes: SIZE } });
    expect(speakerLockDownloadPercent(half)).toBe(50);
    expect(speakerLockBusy(half)).toBe(true);
    expect(speakerLockBusy(status({ engine: { state: 'loading' } }, { state: 'installed' }))).toBe(true);
    expect(speakerLockBusy(status())).toBe(false);
  });
});

describe('声纹锁模型卡 · 渲染', () => {
  it('默认关闭、未下载：头部模型名 + 规格 + 「未下载」+ 下载（约 27MB）；路径 + 自动目录说明；关闭不加载 + 开启自动下载提示', () => {
    const { html } = render(status());
    expect(html).toContain('data-state="notDownloaded"');
    expect(html).toContain('data-effect="off"');
    expect(text(html)).toContain(t.title('3D-Speaker CAM++', 192, 27));
    expect(html).toContain(t.state.notDownloaded);
    expect(html).toContain('data-action="download"');
    expect(text(html)).toContain(t.download(27));
    expect(html).toContain(PATH);
    expect(text(html)).toContain(t.autoDir);
    expect(text(html)).toContain(t.effect.off(true));
  });

  it('拦截 + 下载中：进度 + 限速说明 + 下完生效的效果句，没有主动作', () => {
    const download = { phase: 'downloading' as const, receivedBytes: 14_140_569, totalBytes: SIZE, source: 'github.com', bytesPerSecond: 1024 * 1024, limitBytesPerSecond: 1024 * 1024 };
    const { html } = render(status({ mode: 'enforce' }, { state: 'downloading', download }));
    expect(html).toContain('data-state="downloading"');
    expect(text(html)).toContain(t.downloadingPercent(50));
    expect(html).toContain('cpm-speaker-model-progress');
    expect(text(html)).toContain(t.progress('13.5', '27.0', '1.0', 'github.com'));
    expect(text(html)).toContain(t.limited);
    expect(html).not.toContain('cpm-speaker-model-action');
    expect(text(html)).toContain(t.effect.pendingDownload(t.modeShort.enforce, true));
  });

  it('下载失败：原因 + 重试；拦截但模型未就绪 → 目前不拦截', () => {
    const { html } = render(status({ mode: 'enforce' }, { state: 'failed', download: { phase: 'error', receivedBytes: 0, totalBytes: SIZE, error: '所有下载源都失败' } }));
    expect(html).toContain('data-state="downloadFailed"');
    expect(html).toContain('data-action="retry"');
    expect(text(html)).toContain(t.failed('所有下载源都失败'));
    expect(html).toContain('data-effect="notReady"');
    expect(text(html)).toContain(t.effect.notReady(t.modeShort.enforce, true));
    // 没带 errorKind 的旧状态按 other 兜底，仍要有一句人话
    expect(html).toContain('data-kind="other"');
    expect(text(html)).toContain(t.failureHint.other);
  });

  /**
   * 失败大类决定「该怎么办」那句话：manifest 要明说不是用户的网络（2026-12-18 内测反馈里用户为此反复换梯子），
   * 原始报错降级为细节行仍要在（排查时要得到）。
   */
  it('下载失败按大类给指路文案，原始报错仍作为细节保留', () => {
    const raw = 'model.onnx 所有下载源都失败——github.com 第 1 次：上游文件体积与清单不符';
    const renderKind = (errorKind: 'manifest' | 'tls' | 'disk' | 'unreachable'): string =>
      render(status({ mode: 'enforce' }, { state: 'failed', download: { phase: 'error', receivedBytes: 0, totalBytes: SIZE, error: raw, errorKind } })).html;

    const manifest = renderKind('manifest');
    expect(manifest).toContain('data-kind="manifest"');
    expect(text(manifest)).toContain(t.failureHint.manifest);
    expect(text(manifest)).toContain(t.failed(raw));

    expect(text(renderKind('tls'))).toContain(t.failureHint.tls);
    expect(text(renderKind('disk'))).toContain(t.failureHint.disk);
    expect(text(renderKind('unreachable'))).toContain(t.failureHint.unreachable);
    // 分类之间不串台
    expect(text(renderKind('tls'))).not.toContain(t.failureHint.manifest);
  });

  it('体积不符：文件不完整 + 重新下载（force=true）', () => {
    const { html } = render(status({ mode: 'observe' }, { state: 'sizeMismatch', fileBytes: 1024 * 1024 }));
    expect(html).toContain('data-state="sizeMismatch"');
    expect(html).toContain('data-action="redownload"');
    expect(text(html)).toContain(t.sizeMismatch('1.0', '27.0'));
  });

  it('已就绪 + 已生效：已就绪 Tag、删除走 Popconfirm，确认后调删除接口并写回缓存', async () => {
    const ready = status({ mode: 'enforce', effective: true, unavailable: undefined }, { state: 'installed', fileBytes: SIZE });
    const after = status({ mode: 'enforce' }, { state: 'missing' });
    probe.deleteSpeakerLockModel.mockResolvedValue(after);
    const { html, client } = render(ready);
    expect(html).toContain('data-state="ready"');
    expect(html).toContain(t.state.ready);
    expect(html).toContain('data-effect="active"');
    expect(text(html)).toContain(t.effect.active(t.modeShort.enforce, true));
    expect(html).toContain('data-action="remove"');
    const confirm = probe.confirms.find((entry) => entry.title === t.removeConfirm);
    expect(confirm?.onConfirm).toBeDefined();
    confirm?.onConfirm?.();
    await vi.waitFor(() => expect(client.getQueryData(SPEAKER_LOCK_STATUS_QUERY_KEY)).toEqual(after));
    expect(probe.deleteSpeakerLockModel).toHaveBeenCalledTimes(1);
  });

  it('自定义模型目录：不给下载 / 删除按钮，注明文件需自己放', () => {
    const { html } = render(status({ mode: 'enforce' }, { state: 'missing', customDir: true, path: '/mine/3dspeaker/model.onnx' }));
    expect(html).toContain('data-custom="1"');
    expect(html).not.toContain('cpm-speaker-model-action');
    expect(text(html)).toContain(t.customDir);
    expect(html).toContain('/mine/3dspeaker/model.onnx');
  });
});

describe('声纹锁模型卡 · 挂载点', () => {
  it('高级设置弹窗 NAMESPACE_EXTRAS 与「权限与安全」面声纹锁组都挂了这张卡（10-16 起声纹锁从对话组搬到权限与安全）', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const src = path.resolve(__dirname, '../src/components/settings');
    expect(fs.readFileSync(path.join(src, 'compact/AdvancedSettingsModal.tsx'), 'utf8')).toMatch(/speakerLock: SpeakerLockModelCard/);
    expect(fs.readFileSync(path.join(src, 'modal/panes/PermissionPane.tsx'), 'utf8')).toMatch(/lead: <SpeakerLockModelCard \/>/);
    expect(fs.readFileSync(path.join(src, 'modal/panes/ConversationPane.tsx'), 'utf8')).not.toMatch(/SpeakerLockModelCard/);
  });
});
