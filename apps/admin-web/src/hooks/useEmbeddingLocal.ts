/**
 * 本机 Embedding 的状态与操作（设置 › 大搜 的本机模型卡 / 安装引导 Embedding 步共用同一份缓存）：
 * - useEmbeddingStatus：GET /search/embedding/status；有模型在下载 / 校验、或向量引擎在加载时每秒刷新，其余不轮询；
 *   忙→闲的那一下让就绪体检重拉（清单与右栏体检跟着变）；
 * - useEmbeddingActions：下载 / 重新下载（force）/ 删除模型；成功后把返回的新状态写回缓存并失效体检。
 *   方式（local / remote）与选中模型由上方配置表单（PUT /config/search）决定，这里不写配置。
 * 口径（用户拍板，2026-10）：embedding 默认走本机，但模型绝不自动下载——只有用户点了「下载」才下；
 * 没下载 = 记忆检索只走关键词全文（FTS-only），不是错误，界面如实、平和地说明即可。
 */
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteEmbeddingModel, downloadEmbeddingModel, fetchEmbeddingStatus } from '../api/admin';
import type { EmbeddingLocalModelInfo, SearchEmbeddingStatus } from '../types/api';
import { PRECHECK_QUERY_KEY } from './useSetupChecklist';

export const EMBEDDING_STATUS_QUERY_KEY = ['search', 'embedding', 'status'] as const;
const BUSY_REFRESH_MS = 1_000;
const MB = 1024 * 1024;

/** 卡片头部状态：外部端点 / 模型未下载 / 下载中 / 下载失败 / 引擎不可用 / 就绪（按配置选中的那一档判断）。 */
export type EmbeddingCardState = 'remote' | 'notDownloaded' | 'downloading' | 'downloadFailed' | 'failed' | 'ready';

/** 卡片主按钮：手动下载 / 重试；remote、下载中、不可用、就绪都没有主按钮（切换方式走上方表单）。 */
export type EmbeddingPrimaryAction = 'download' | 'retry';

/** 有活在跑（下载 / 校验 / 引擎加载）：需要轮询进度。 */
export function embeddingBusy(status: SearchEmbeddingStatus | undefined): boolean {
  if (status === undefined) return false;
  return status.engine.state === 'loading' || status.models.some((model) => model.download.phase === 'downloading' || model.download.phase === 'verifying');
}

/** 配置选中的那一档模型（status.localModel）。 */
export function selectedEmbeddingModel(status: SearchEmbeddingStatus | undefined): EmbeddingLocalModelInfo | undefined {
  return status?.models.find((model) => model.id === status.localModel);
}

export function embeddingCardState(status: SearchEmbeddingStatus): EmbeddingCardState {
  if (status.provider !== 'local') return 'remote';
  const model = selectedEmbeddingModel(status);
  if (model?.download.phase === 'downloading' || model?.download.phase === 'verifying') return 'downloading';
  if (model?.installed !== true) return model?.download.phase === 'error' ? 'downloadFailed' : 'notDownloaded';
  if (status.engine.state === 'failed') return 'failed';
  return 'ready';
}

export function embeddingPrimaryAction(state: EmbeddingCardState): EmbeddingPrimaryAction | undefined {
  if (state === 'notDownloaded') return 'download';
  if (state === 'downloadFailed') return 'retry';
  return undefined;
}

/** 本机语义召回已可用：方式是本机、选中模型齐备、引擎没坏。 */
export function embeddingLocalReady(status: SearchEmbeddingStatus | undefined): boolean {
  return status !== undefined && embeddingCardState(status) === 'ready';
}

/** 字节 → 整数 MB（文案用）。 */
export function embeddingMb(bytes: number): number {
  return Math.round(bytes / MB);
}

/** 下载进度百分比（0–100 整数）。 */
export function embeddingDownloadPercent(model: EmbeddingLocalModelInfo): number {
  const { receivedBytes, totalBytes } = model.download;
  return totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0;
}

export function useEmbeddingStatus(enabled = true) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: EMBEDDING_STATUS_QUERY_KEY,
    queryFn: fetchEmbeddingStatus,
    enabled,
    retry: false,
    refetchInterval: (state) => (embeddingBusy(state.state.data) ? BUSY_REFRESH_MS : false),
  });
  // 忙 → 闲（下载完 / 失败、加载完）：体检重拉，清单状态跟上
  const wasBusy = useRef(false);
  const busy = embeddingBusy(query.data);
  useEffect(() => {
    if (wasBusy.current && !busy) void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
    wasBusy.current = busy;
  }, [busy, queryClient]);
  return query;
}

export function useEmbeddingActions() {
  const queryClient = useQueryClient();
  const settle = (status: SearchEmbeddingStatus): void => {
    queryClient.setQueryData(EMBEDDING_STATUS_QUERY_KEY, status);
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  };
  const download = useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) => downloadEmbeddingModel(id, force === true),
    onSuccess: settle,
  });
  const remove = useMutation({ mutationFn: (id: string) => deleteEmbeddingModel(id), onSuccess: settle });
  return { download, remove };
}
