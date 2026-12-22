/**
 * 本机语音转写的状态与操作（设置页本机模型卡片 / 就绪清单的一键动作 / 引导向导共用同一份缓存）：
 * - useAsrStatus：GET /asr/status；有模型在下载 / 校验、或识别线程在加载时每秒刷新，其余不轮询；
 *   忙→闲的那一下让就绪体检重拉（清单与右栏体检跟着变绿）；
 * - useAsrLocalActions：一键开启 / 改用本机转写（写配置 enabled=true + provider=local；服务端发现模型缺失会自动开始下载，
 *   这里再兜一次：还没在下就点下载）、下载 / 重新下载 / 删除模型。写配置走配置中心（配置文件提供的键会 400 并指路，原样抛给调用方提示）。
 * 语音转写默认开启（本机方式），模型缺失时服务端在后台自动下载——界面主要是显示进度 / 失败原因 / 重试，用户关掉时一键重新开。
 */
import { useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { deleteAsrModel, downloadAsrModel, fetchAsrStatus, updateConfigNamespace, verifyAsrModel } from '../api/admin';
import type { AsrLocalModelInfo, AsrStatus } from '../types/api';
import { PRECHECK_QUERY_KEY } from './useSetupChecklist';

export const ASR_STATUS_QUERY_KEY = ['asr', 'status'] as const;
const BUSY_REFRESH_MS = 1_000;
const MB = 1024 * 1024;

/** 有活在跑（下载 / 校验 / 加载）：需要轮询进度。 */
export function asrBusy(status: AsrStatus | undefined): boolean {
  if (status === undefined) return false;
  return status.engine.state === 'loading' || status.models.some((model) => model.download.phase === 'downloading' || model.download.phase === 'verifying');
}

/** 实际会用的那个模型（auto 已按内存解析）。 */
export function effectiveAsrModel(status: AsrStatus | undefined): AsrLocalModelInfo | undefined {
  return status?.models.find((model) => model.id === status.effectiveModelId);
}

/** 本机转写已经可用：开着、方式是本机、模型齐备。 */
export function asrLocalReady(status: AsrStatus | undefined): boolean {
  return status !== undefined && status.enabled && status.provider === 'local' && effectiveAsrModel(status)?.installed === true;
}

/** 外部方式开着、最近一次外部转写失败且晚于最近一次成功（界面要如实提示并给「改用本机」）。 */
export function asrRemoteFailing(status: AsrStatus | undefined): boolean {
  const remote = status?.remote;
  const failure = remote?.lastFailure;
  if (status === undefined || !status.enabled || status.provider !== 'remote' || failure === undefined) return false;
  return remote?.lastSuccessAt === undefined || remote.lastSuccessAt <= failure.at;
}

/** 字节 → 整数 MB（文案用）。 */
export function asrMb(bytes: number): number {
  return Math.round(bytes / MB);
}

/** 下载进度百分比（0–100 整数）。 */
export function asrDownloadPercent(model: AsrLocalModelInfo): number {
  const { receivedBytes, totalBytes } = model.download;
  return totalBytes > 0 ? Math.min(100, Math.floor((receivedBytes / totalBytes) * 100)) : 0;
}

export function useAsrStatus(enabled = true) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ASR_STATUS_QUERY_KEY,
    queryFn: fetchAsrStatus,
    enabled,
    retry: false,
    refetchInterval: (state) => (asrBusy(state.state.data) ? BUSY_REFRESH_MS : false),
  });
  // 忙 → 闲（下载完 / 失败、加载完）：体检重拉，清单状态跟上
  const wasBusy = useRef(false);
  const busy = asrBusy(query.data);
  useEffect(() => {
    if (wasBusy.current && !busy) void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
    wasBusy.current = busy;
  }, [busy, queryClient]);
  return query;
}

export function useAsrLocalActions() {
  const queryClient = useQueryClient();
  const settle = (status: AsrStatus): void => {
    queryClient.setQueryData(ASR_STATUS_QUERY_KEY, status);
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  };
  const download = useMutation({
    mutationFn: ({ id, force }: { id: string; force?: boolean }) => downloadAsrModel(id, force === true),
    onSuccess: settle,
  });
  const remove = useMutation({ mutationFn: (id: string) => deleteAsrModel(id), onSuccess: settle });
  const verify = useMutation({ mutationFn: (id: string) => verifyAsrModel(id) });
  /** 一键开启 / 改用本机：开转写、切到本机方式；生效的模型还没下就开始下（服务端通常已自动开始，这里只兜底）。 */
  const enableLocal = useMutation({
    mutationFn: async (): Promise<AsrStatus> => {
      await updateConfigNamespace('asr', { enabled: true, provider: 'local' });
      void queryClient.invalidateQueries({ queryKey: ['config'] });
      const status = await fetchAsrStatus();
      const model = effectiveAsrModel(status);
      if (model !== undefined && !model.installed && model.download.phase !== 'downloading' && model.download.phase !== 'verifying') {
        return downloadAsrModel(model.id);
      }
      return status;
    },
    onSuccess: settle,
  });
  return { download, remove, enableLocal, verify };
}
