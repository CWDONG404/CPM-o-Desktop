/**
 * 语音转写默认开启后的界面状态（静态渲染，缓存里预置 /asr/status 与 asr 配置面，不发请求）：
 * - 设置页本机模型卡片：自动下载中（进度 + 会话中限速）/ 下载失败（原因 + 重试）/ 用户关掉（开启）/ 外部服务最近一次失败
 *   （时间 · 大类 + 原始报错 + 回退情况 + 「改用本机」）/ 就绪（没有主按钮）；
 * - 就绪清单「语音转写」行：自动下载中显示行内进度、外部失败显示「改用本机」、就绪行不出一键动作。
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

import { ASR_STATUS_QUERY_KEY } from '../src/hooks/useAsrLocal';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { AsrLocalModelCard } from '../src/components/settings/AsrLocalModelCard';
import { SetupRowView } from '../src/components/setup/SetupChecklist';
import type { SetupRow } from '../src/components/setup/setupModel';
import type { AsrLocalModelInfo, AsrStatus, ConfigNamespaceDescriptor } from '../src/types/api';

/** 静态渲染按语言 store 的初始态出文案：断言按同一语言取。 */
const t = getMessages(useLocaleStore.getState().locale).asr;

function model(id: AsrLocalModelInfo['id'], patch: Partial<AsrLocalModelInfo> = {}): AsrLocalModelInfo {
  const sizeBytes = id === 'sensevoice-small' ? 239_549_735 : id === 'paraformer-zh-small' ? 81_904_027 : 26_355_706;
  return {
    id,
    label: id,
    origin: '',
    sizeBytes,
    residentMb: id === 'sensevoice-small' ? 840 : 360,
    punctuation: id === 'sensevoice-small',
    languages: '',
    installed: false,
    dir: '/tmp',
    download: { phase: 'idle', receivedBytes: 0, totalBytes: sizeBytes },
    ...patch,
  };
}

function status(patch: Partial<AsrStatus> = {}, sensevoice: Partial<AsrLocalModelInfo> = {}): AsrStatus {
  return {
    enabled: true,
    provider: 'local',
    localModel: 'auto',
    effectiveModelId: 'sensevoice-small',
    autoModelId: 'sensevoice-small',
    totalMemoryBytes: 32 * 1024 ** 3,
    threads: 2,
    modelsRoot: '/tmp/models/asr',
    models: [model('sensevoice-small', sensevoice), model('paraformer-zh-small')],
    engine: { state: 'idle', queueLength: 0, idleReleaseMinutes: 5 },
    autoDownload: true,
    remote: { consecutiveFailures: 0, failures: 0, successes: 0, fallbackEnabled: true, fallbackReady: false, fallbacks: 0 },
    streaming: { enabled: true, active: false, model: model('zipformer-ctc-small-zh'), engine: { state: 'idle', streams: 0 } },
    ...patch,
  };
}

const ASR_CONFIG: ConfigNamespaceDescriptor = { namespace: 'asr', label: 'asr', version: 1, fields: [] };

function render(node: React.ReactElement, value: AsrStatus): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(ASR_STATUS_QUERY_KEY, value);
  client.setQueryData(['config', 'asr'], ASR_CONFIG);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

const downloading = { phase: 'downloading' as const, receivedBytes: 120_000_000, totalBytes: 239_549_735, source: 'hf-mirror.com', limitBytesPerSecond: 1024 * 1024 };
const FAILURE = { at: Date.UTC(2026, 9, 4, 6, 3, 9), kind: 'auth' as const, error: 'asr(dashscope-ws) 连接失败：Error: Unexpected server response: 401' };

describe('本机模型卡片', () => {
  it('自动下载中：状态「下载中」、进度与限速说明，没有主按钮', () => {
    const html = render(<AsrLocalModelCard />, status({}, { download: downloading }));
    expect(html).toContain('data-state="downloading"');
    expect(html).toContain(t.card.state.downloading);
    expect(html).toContain(t.card.limited('1'));
    expect(html).not.toContain('cpm-asr-primary');
  });

  it('下载失败：状态「下载失败」+ 原因 + 「重试下载」', () => {
    const html = render(<AsrLocalModelCard />, status({}, { download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: 'model.int8.onnx 所有下载源都失败' } }));
    expect(html).toContain('data-state="downloadFailed"');
    expect(html).toContain('data-action="retry"');
    expect(html).toContain(t.card.retryDownload);
    expect(html).toContain('model.int8.onnx 所有下载源都失败');
  });

  it('模型缺失、还没开始下：「现在下载」+ 自动下载说明', () => {
    const html = render(<AsrLocalModelCard />, status());
    expect(html).toContain('data-action="download"');
    expect(html).toContain(t.card.downloadNow(228));
    expect(html).toContain(t.card.autoDownloadHint);
  });

  it('用户关掉了：「已关闭」+ 一键重新开启（写明首次下载体积）', () => {
    const html = render(<AsrLocalModelCard />, status({ enabled: false }));
    expect(html).toContain('data-state="off"');
    expect(html).toContain('data-action="enable"');
    expect(html).toContain(t.card.enable(228));
  });

  it('外部服务最近一次失败：时间 · 大类、原始报错、回退情况与「改用本机」', () => {
    const remote = { ...status().remote, lastFailure: FAILURE, consecutiveFailures: 4, failures: 4 };
    const html = render(<AsrLocalModelCard />, status({ provider: 'remote', remote }));
    expect(html).toContain('data-state="remoteFailing"');
    expect(html).toContain('data-failing="1"');
    expect(html).toContain(t.card.remote.kinds.auth);
    expect(html).toContain('Unexpected server response: 401');
    expect(html).toContain(t.card.remote.fallbackNoModel);
    expect(html).toContain('data-action="switchLocal"');
    expect(html).toContain(t.card.switchLocal(228));
  });

  it('外部服务正常：说明一句、给「改用本机」，不出失败提示', () => {
    const html = render(<AsrLocalModelCard />, status({ provider: 'remote', remote: { ...status().remote, successes: 3, lastSuccessAt: 5 } }, { installed: true }));
    expect(html).toContain('data-state="remote"');
    expect(html).toContain('data-failing="0"');
    expect(html).toContain(t.card.switchLocalInstalled);
  });

  it('就绪：没有主按钮；已下载模型行有「校验」与「重新下载」', () => {
    const html = render(<AsrLocalModelCard />, status({}, { installed: true }));
    expect(html).toContain('data-state="ready"');
    expect(html).not.toContain('cpm-asr-primary');
    expect(html).toContain(t.card.verify);
    expect(html).toContain(t.card.redownload);
    const notInstalled = render(<AsrLocalModelCard />, status());
    expect(notInstalled).not.toContain(t.card.verify);
  });

  it('边说边出字：流式模型一行（可下载）+ 现状一句话（等模型 / 生效 / 关着 / 外部方式不支持）', () => {
    const waiting = render(<AsrLocalModelCard />, status({}, { installed: true }));
    expect(waiting).toContain('data-model="zipformer-ctc-small-zh"');
    expect(waiting).toContain(t.modelNames['zipformer-ctc-small-zh'].label);
    expect(waiting).toContain(t.card.streaming.waiting);
    const streamingModel = { ...status().streaming.model, installed: true };
    const active = render(<AsrLocalModelCard />, status({ streaming: { enabled: true, active: true, model: streamingModel, engine: { state: 'ready', streams: 0 } } }, { installed: true }));
    expect(active).toContain('cpm-asr-streaming" data-state="active"');
    expect(active).toContain(t.card.streaming.active);
    const off = render(<AsrLocalModelCard />, status({ streaming: { enabled: false, active: false, model: streamingModel, engine: { state: 'idle', streams: 0 } } }, { installed: true }));
    expect(off).toContain(t.card.streaming.off.replace(/"/g, '&quot;'));
    expect(render(<AsrLocalModelCard />, status({ provider: 'remote' }))).toContain(t.card.streaming.remote);
  });
});

describe('就绪清单「语音转写」行', () => {
  const row = (state: SetupRow['state']): SetupRow => ({
    key: 'asr',
    messageKey: 'asr',
    required: false,
    fallbackHref: '/settings?ns=asr&field=enabled',
    title: '语音转写',
    why: 'why',
    state,
    detail: 'detail',
    href: '/settings?ns=asr&field=localModel',
    actionLabel: 'go',
  });

  it('自动下载中：行内进度 + 会话中限速；外部失败：「改用本机」；就绪行不出一键动作', () => {
    const progress = render(<SetupRowView row={row('warn')} onNavigate={() => undefined} />, status({}, { download: downloading }));
    expect(progress).toContain('cpm-asr-quick');
    expect(progress).toContain('data-phase="downloading"');
    expect(progress).toContain(t.quick.downloading(50));
    expect(progress).toContain(t.quick.limited);

    const remote = { ...status().remote, lastFailure: FAILURE, consecutiveFailures: 1, failures: 1 };
    const failing = render(<SetupRowView row={row('warn')} onNavigate={() => undefined} />, status({ provider: 'remote', remote }));
    expect(failing).toContain(t.quick.switchLocal(228));

    const ready = render(<SetupRowView row={row('ok')} onNavigate={() => undefined} />, status({}, { installed: true }));
    expect(ready).not.toContain('cpm-asr-quick');
  });
});
