/**
 * 声纹锁默认模型（3D-Speaker CAM++）的状态与操作（设置 › 权限与安全 › 声纹锁 的模型卡；高级设置弹窗里同一块）：
 * - useSpeakerLockStatus：GET /speaker-lock/status；模型在下载 / 引擎在加载时每秒刷新，其余不轮询；
 *   声纹锁配置一变（切模式 / 改模型目录，PUT /config/speakerLock 之后配置描述符的版本会变）立刻重拉——
 *   mode 从 off 切到 observe / enforce 时服务端会自动开始下载，卡片要马上看到「下载中」；忙→闲那一下让就绪体检重拉；
 * - useSpeakerLockActions：下载 / 重试 / 重新下载（force）/ 删除；成功后把返回的新状态写回缓存并失效体检。
 * 纯函数（卡片状态 / 主动作 / 效果一句话 / 百分比）单测见 test/speaker-lock-model-card.test.tsx。
 */
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteSpeakerLockModel, downloadSpeakerLockModel, fetchSpeakerLockStatus } from '../api/admin';
import type { SpeakerLockStatus } from '../types/api';
import { useConfig } from './useConfig';
import { PRECHECK_QUERY_KEY } from './useSetupChecklist';

export const SPEAKER_LOCK_NAMESPACE = 'speakerLock';
export const SPEAKER_LOCK_STATUS_QUERY_KEY = ['speaker-lock', 'status'] as const;
const BUSY_REFRESH_MS = 1_000;
const MB = 1024 * 1024;

/** 卡片头部状态：未下载 / 下载中 / 下载失败 / 文件不完整 / 加载失败 / 已就绪。 */
export type SpeakerLockCardState = 'notDownloaded' | 'downloading' | 'downloadFailed' | 'sizeMismatch' | 'engineFailed' | 'ready';

/** 卡片主动作：下载 / 重试 / 重新下载（先删再下）/ 删除；自定义模型目录与下载中没有主动作。 */
export type SpeakerLockPrimaryAction = 'download' | 'retry' | 'redownload' | 'remove';

/** 「当前效果」一句话的口径：停用 / 关闭 / 已生效 / 下载中（下完生效）/ 模型没就绪（目前不过滤）。 */
export type SpeakerLockEffect = 'disabled' | 'off' | 'active' | 'pendingDownload' | 'notReady';

export function speakerLockCardState(status: SpeakerLockStatus): SpeakerLockCardState {
  switch (status.model.state) {
    case 'downloading':
      return 'downloading';
    case 'failed':
      return 'downloadFailed';
    case 'sizeMismatch':
      return 'sizeMismatch';
    case 'missing':
      return 'notDownloaded';
    default:
      return status.engine.state === 'failed' ? 'engineFailed' : 'ready';
  }
}

export function speakerLockPrimaryAction(status: SpeakerLockStatus): SpeakerLockPrimaryAction | undefined {
  if (status.model.customDir) return undefined;
  const state = speakerLockCardState(status);
  if (state === 'notDownloaded') return 'download';
  if (state === 'downloadFailed') return 'retry';
  if (state === 'sizeMismatch' || state === 'engineFailed') return 'redownload';
  if (state === 'ready') return 'remove';
  return undefined;
}

export function speakerLockEffect(status: SpeakerLockStatus): SpeakerLockEffect {
  if (!status.enabled) return 'disabled';
  if (status.mode === 'off') return 'off';
  if (status.effective) return 'active';
  return status.model.state === 'downloading' ? 'pendingDownload' : 'notReady';
}

/** 有活在跑（下载 / 校验 / 引擎加载）：需要轮询。 */
export function speakerLockBusy(status: SpeakerLockStatus | undefined): boolean {
  return status !== undefined && (status.model.state === 'downloading' || status.engine.state === 'loading');
}

/** 下载进度百分比（0–100 整数）。 */
export function speakerLockDownloadPercent(status: SpeakerLockStatus): number {
  const { receivedBytes, totalBytes } = status.model.download;
  return totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0;
}

/** 字节 → 整数 MB（文案用）。 */
export function speakerLockMb(bytes: number): number {
  return Math.round(bytes / MB);
}

/** 字节 → 一位小数 MB（进度行用）。 */
export function speakerLockMb1(bytes: number): string {
  return (bytes / MB).toFixed(1);
}

export function useSpeakerLockStatus(enabled = true) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: SPEAKER_LOCK_STATUS_QUERY_KEY,
    queryFn: fetchSpeakerLockStatus,
    enabled,
    retry: false,
    refetchInterval: (state) => (speakerLockBusy(state.state.data) ? BUSY_REFRESH_MS : false),
  });
  // 配置变了（切模式 / 改目录）：立刻重拉（off → 开启时服务端已经开始自动下载）
  const { data: config } = useConfig(SPEAKER_LOCK_NAMESPACE);
  const version = config?.version;
  const lastVersion = useRef(version);
  const { refetch } = query;
  useEffect(() => {
    if (lastVersion.current === version) return;
    lastVersion.current = version;
    if (enabled) void refetch();
  }, [version, enabled, refetch]);
  // 忙 → 闲（下载完 / 失败、加载完）：体检重拉，右栏体检跟着变
  const wasBusy = useRef(false);
  const busy = speakerLockBusy(query.data);
  useEffect(() => {
    if (wasBusy.current && !busy) void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
    wasBusy.current = busy;
  }, [busy, queryClient]);
  return query;
}

export function useSpeakerLockActions() {
  const queryClient = useQueryClient();
  const settle = (status: SpeakerLockStatus): void => {
    queryClient.setQueryData(SPEAKER_LOCK_STATUS_QUERY_KEY, status);
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  };
  const download = useMutation({ mutationFn: (force: boolean) => downloadSpeakerLockModel(force), onSuccess: settle });
  const remove = useMutation({ mutationFn: () => deleteSpeakerLockModel(), onSuccess: settle });
  return { download, remove };
}
