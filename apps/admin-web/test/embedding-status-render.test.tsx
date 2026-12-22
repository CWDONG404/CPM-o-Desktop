/**
 * 本机 Embedding 模型卡的界面状态（静态渲染，缓存里预置 /search/embedding/status，不发请求）：
 * - 模型未下载：状态「模型未下载」+ 主按钮「下载默认模型（约 129MB）」+「不下载也能用」说明 + 向量路「只走关键词全文」；
 * - 选中大档未下载：主按钮按 552MB 说「下载所选模型」；
 * - 下载中：状态「下载中」、进度条 + 已收 / 总 MB + 速度 + 来源主机，没有主按钮；校验中显示校验说明；
 * - 下载失败：状态「下载失败」+ 原因 + 「重试下载」；
 * - 就绪：状态 Tag「已就绪」、没有主按钮、「正在使用」、引擎已加载 + 耗时、向量路「语义召回已生效」；
 * - 外部端点：只显示一句说明，没有下载主按钮；
 * - 引擎 failed：状态「不可用」+ detail；
 * - 删除：行里的「删除」走 Popconfirm，确认后调用 deleteEmbeddingModel 并把返回状态写回缓存（没有 DOM：Popconfirm 用替身捕获 onConfirm）。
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
    /** 每次渲染里 Popconfirm 收到的 { title, onConfirm }（按出现顺序）。 */
    confirms: [] as Array<{ title: unknown; onConfirm: (() => void) | undefined }>,
    deleteEmbeddingModel: vi.fn(),
    downloadEmbeddingModel: vi.fn(),
  };
});

// 没有 DOM 环境：Popconfirm 的弹层在 SSR 不渲染，用替身把 title / onConfirm 记下来，等价于「用户点了确认」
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
  return { ...actual, deleteEmbeddingModel: probe.deleteEmbeddingModel, downloadEmbeddingModel: probe.downloadEmbeddingModel };
});

import { EMBEDDING_STATUS_QUERY_KEY } from '../src/hooks/useEmbeddingLocal';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { EmbeddingLocalModelCard } from '../src/components/settings/EmbeddingLocalModelCard';
import type { EmbeddingLocalModelInfo, SearchEmbeddingStatus } from '../src/types/api';

/** 静态渲染按语言 store 的初始态出文案：断言按同一语言取。 */
const t = getMessages(useLocaleStore.getState().locale).embedding;

const SMALL_BYTES = 135_138_591; // ≈ 129MB
const LARGE_BYTES = 578_813_952; // ≈ 552MB

function model(id: EmbeddingLocalModelInfo['id'], patch: Partial<EmbeddingLocalModelInfo> = {}): EmbeddingLocalModelInfo {
  const small = id === 'multilingual-e5-small';
  const sizeBytes = small ? SMALL_BYTES : LARGE_BYTES;
  return {
    id,
    label: small ? 'multilingual-e5-small int8（129MB，384维）' : 'multilingual-e5-large q8（552MB，1024维）',
    dim: small ? 384 : 1024,
    sizeBytes,
    residentMb: small ? 250 : 900,
    installed: false,
    dir: `/tmp/models/embedding/${id}`,
    download: { phase: 'idle', receivedBytes: 0, totalBytes: sizeBytes },
    ...patch,
  };
}

function status(patch: Partial<SearchEmbeddingStatus> = {}, small: Partial<EmbeddingLocalModelInfo> = {}, large: Partial<EmbeddingLocalModelInfo> = {}): SearchEmbeddingStatus {
  return {
    provider: 'local',
    localModel: 'multilingual-e5-small',
    models: [model('multilingual-e5-small', small), model('multilingual-e5-large', large)],
    engine: { state: 'idle' },
    vectorEnabled: false,
    modelsRoot: '/tmp/models/embedding',
    ...patch,
  };
}

function render(value: SearchEmbeddingStatus): { html: string; client: QueryClient } {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(EMBEDDING_STATUS_QUERY_KEY, value);
  const html = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <EmbeddingLocalModelCard />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { html, client };
}

const downloading = { phase: 'downloading' as const, receivedBytes: 67_569_295, totalBytes: SMALL_BYTES, source: 'hf-mirror.com', bytesPerSecond: 3 * 1024 * 1024 };

beforeEach(() => {
  probe.confirms.length = 0;
  probe.deleteEmbeddingModel.mockReset();
  probe.downloadEmbeddingModel.mockReset();
});

describe('本机 Embedding 模型卡', () => {
  it('模型未下载：主按钮「下载默认模型（约 129MB）」+ 不下载也能用的说明 + 只走关键词全文', () => {
    const { html } = render(status());
    expect(html).toContain('data-state="notDownloaded"');
    expect(html).toContain(t.card.state.notDownloaded);
    expect(html).toContain('data-action="download"');
    expect(html).toContain(t.card.downloadDefault(129));
    expect(html).toContain('129');
    expect(html).toContain(t.card.skipHint);
    expect(html).toContain('data-vector="0"');
    expect(html).toContain(t.card.vector.off);
    expect(html).toContain('/tmp/models/embedding');
    // 两档都列出来：体积 / 维度 / 常驻
    expect(html).toContain('data-model="multilingual-e5-small"');
    expect(html).toContain('data-model="multilingual-e5-large"');
    expect(html).toContain(t.card.dim(384));
    expect(html).toContain(t.card.dim(1024));
    expect(html).toContain(t.card.resident(900));
    expect(html).toContain(t.modelNames['multilingual-e5-small']);
  });

  it('选中大档且未下载：主按钮按 552MB 说「下载所选模型」', () => {
    const { html } = render(status({ localModel: 'multilingual-e5-large' }));
    expect(html).toContain('data-state="notDownloaded"');
    expect(html).toContain(t.card.downloadSelected(552));
    expect(html).not.toContain(t.card.downloadDefault(129));
  });

  it('下载中：状态「下载中」、进度 + 已收/总 MB + 速度 + 来源主机，没有主按钮；校验中显示校验说明', () => {
    const { html } = render(status({}, { download: downloading }));
    expect(html).toContain('data-state="downloading"');
    expect(html).toContain(t.card.state.downloading);
    expect(html).toContain('cpm-embedding-progress');
    expect(html).toContain(t.card.progress(64, 129, '3.0', 'hf-mirror.com'));
    expect(html).not.toContain('cpm-embedding-primary');
    const verifying = render(status({}, { download: { phase: 'verifying', receivedBytes: SMALL_BYTES, totalBytes: SMALL_BYTES } })).html;
    expect(verifying).toContain('data-state="downloading"');
    expect(verifying).toContain(t.card.verifying);
  });

  it('下载失败：状态「下载失败」+ 原因 + 「重试下载」', () => {
    const { html } = render(status({}, { download: { phase: 'error', receivedBytes: 1, totalBytes: 2, error: 'onnx/model_int8.onnx 所有下载源都失败' } }));
    expect(html).toContain('data-state="downloadFailed"');
    expect(html).toContain('data-action="retry"');
    expect(html).toContain(t.card.retryDownload);
    expect(html).toContain('onnx/model_int8.onnx 所有下载源都失败');
  });

  it('就绪：状态 Tag「已就绪」、没有主按钮、「正在使用」、引擎已加载 + 耗时、语义召回已生效', () => {
    const { html } = render(status({ engine: { state: 'ready', modelId: 'multilingual-e5-small', loadMs: 1234, lastEmbedMs: 18 }, vectorEnabled: true }, { installed: true }));
    expect(html).toContain('data-state="ready"');
    expect(html).toContain(t.card.state.ready);
    expect(html).not.toContain('cpm-embedding-primary');
    expect(html).toContain(t.card.inUse);
    expect(html).toContain('cpm-embedding-engine" data-state="ready"');
    expect(html).toContain(t.card.engine.loadMs(1234));
    expect(html).toContain(t.card.engine.lastEmbed(18));
    expect(html).toContain('data-vector="1"');
    expect(html).toContain(t.card.vector.on);
  });

  it('外部端点：只显示一句说明，没有下载主按钮；模型行照常可下载 / 删除', () => {
    const { html } = render(status({ provider: 'remote' }, { installed: true }));
    expect(html).toContain('data-state="remote"');
    expect(html).toContain('cpm-embedding-remote');
    expect(html).toContain(t.card.remoteNote.replace(/"/g, '&quot;'));
    expect(html).not.toContain('cpm-embedding-primary');
    // 方式是外部时选中的那档不算「正在使用」
    expect(html).toContain(t.card.selected);
    expect(html).not.toContain(t.card.inUse);
    expect(html).toContain('data-action="remove"');
  });

  it('引擎 failed：状态「不可用」+ detail', () => {
    const { html } = render(status({ engine: { state: 'failed', modelId: 'multilingual-e5-small', detail: 'worker 退出码 1' } }, { installed: true }));
    expect(html).toContain('data-state="failed"');
    expect(html).toContain(t.card.state.failed);
    expect(html).toContain(t.card.engine.failed('worker 退出码 1'));
  });

  it('删除：按钮包在 Popconfirm 里（标题带模型名），确认后调用 deleteEmbeddingModel 并把新状态写回缓存', async () => {
    const after = status({}, { installed: false });
    probe.deleteEmbeddingModel.mockResolvedValue(after);
    const { html, client } = render(status({}, { installed: true }));
    expect(html).toContain('data-popconfirm="1"');
    expect(html).toContain('data-action="remove"');
    // 只有已下载的那一档出删除按钮 → 恰好一个 Popconfirm
    expect(probe.confirms).toHaveLength(1);
    expect(probe.confirms[0]?.title).toBe(t.card.removeConfirm(t.modelNames['multilingual-e5-small']));
    probe.confirms[0]?.onConfirm?.();
    await vi.waitFor(() => expect(probe.deleteEmbeddingModel).toHaveBeenCalledWith('multilingual-e5-small'));
    await vi.waitFor(() => expect(client.getQueryData(EMBEDDING_STATUS_QUERY_KEY)).toEqual(after));
    expect(probe.downloadEmbeddingModel).not.toHaveBeenCalled();
  });

  it('未下载的模型行没有删除按钮；下载中 / 有残留字节的行有', () => {
    expect(render(status()).html).not.toContain('data-action="remove"');
    expect(render(status({}, { download: downloading })).html).toContain('data-action="remove"');
    expect(render(status({}, { download: { phase: 'error', receivedBytes: 10, totalBytes: 20, error: 'x' } })).html).toContain('data-action="remove"');
  });
});
