/**
 * 就绪清单「语音转写」行上的一键动作（与设置页卡片同一套判定，见 asrCardState / asrPrimaryAction）：
 * 用户关掉了 → 「开启本机语音转写（首次下载约 N MB）」；外部方式没配好 / 最近转写失败 → 「改用本机转写」；
 * 本机方式模型缺失 → 「下载模型」（默认开启后会在后台自动下载，这里可手动提前）；自动下载中 → 行内进度（会话中限速时注明）；
 * 下载失败 → 重试（悬停看原因）。本机转写已就绪时不显示。
 * 点击不冒泡到行（行本身是跳设置页的入口）。开关 / 方式由配置文件提供时置灰并给出文件指路。
 */
import { ThunderboltOutlined } from '@ant-design/icons';
import { Button, Progress, Tooltip, message } from 'antd';
import type { MouseEvent } from 'react';
import { useConfig } from '../../hooks/useConfig';
import { asrDownloadPercent, asrLocalReady, asrMb, effectiveAsrModel, useAsrLocalActions, useAsrStatus } from '../../hooks/useAsrLocal';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import type { AsrLocalModelInfo, AsrStatus } from '../../types/api';
import { fileLockHint } from '../ConfigForm';
import { asrCardState, asrPrimaryAction } from '../settings/AsrLocalModelCard';

/** 清单按钮文案（纯函数，单测用）。 */
export function asrQuickLabel(status: AsrStatus, model: AsrLocalModelInfo, t: { enable: (mb: number) => string; enableInstalled: string; switchLocal: (mb: number) => string; switchLocalInstalled: string; download: (mb: number) => string; failedRetry: string }): string | undefined {
  const action = asrPrimaryAction(asrCardState(status));
  const mb = asrMb(model.sizeBytes);
  switch (action) {
    case 'enable':
      return model.installed ? t.enableInstalled : t.enable(mb);
    case 'switchLocal':
      return model.installed ? t.switchLocalInstalled : t.switchLocal(mb);
    case 'download':
      return t.download(mb);
    case 'retry':
      return t.failedRetry;
    default:
      return undefined;
  }
}

export function AsrQuickEnable({ rowState }: { rowState: string }) {
  const m = useMessages();
  const t = m.asr.quick;
  const { data: status } = useAsrStatus(rowState !== 'ok');
  const { data: config } = useConfig('asr');
  const actions = useAsrLocalActions();
  if (rowState === 'ok' || status === undefined || asrLocalReady(status)) return null;
  const model = effectiveAsrModel(status);
  if (model === undefined) return null;
  const stop = (event: MouseEvent): void => event.stopPropagation();
  const phase = model.download.phase;
  const localOn = status.enabled && status.provider === 'local';
  if (localOn && (phase === 'downloading' || phase === 'verifying')) {
    const limited = phase === 'downloading' && model.download.limitBytesPerSecond !== undefined;
    return (
      <div className="cpm-asr-quick" data-phase={phase} onClick={stop} style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, maxWidth: 360 }}>
        <Progress percent={asrDownloadPercent(model)} size="small" status="active" style={{ flex: 1, margin: 0 }} />
        <span style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, whiteSpace: 'nowrap' }}>
          {phase === 'verifying' ? t.verifying : t.downloading(asrDownloadPercent(model))}
          {limited ? ` · ${t.limited}` : ''}
        </span>
      </div>
    );
  }
  const label = asrQuickLabel(status, model, t);
  if (label === undefined) return null;
  const configAction = !localOn;
  const lockHint = configAction ? fileLockHint(config, ['enabled', 'provider']) : undefined;
  const pending = actions.enableLocal.isPending || actions.download.isPending;
  const fail = (failure: Error): void => void message.error(failure.message);
  const run = (event: MouseEvent): void => {
    event.stopPropagation();
    if (configAction) actions.enableLocal.mutate(undefined, { onError: fail });
    else actions.download.mutate({ id: model.id }, { onError: fail });
  };
  return (
    <div className="cpm-asr-quick" onClick={stop} style={{ marginTop: 4 }}>
      <Tooltip title={lockHint ?? (phase === 'error' ? model.download.error : undefined)}>
        <Button size="small" type="primary" ghost icon={<ThunderboltOutlined />} loading={pending} disabled={lockHint !== undefined} onClick={run}>
          {label}
        </Button>
      </Tooltip>
    </div>
  );
}
