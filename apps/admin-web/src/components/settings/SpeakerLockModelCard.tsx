/**
 * 设置 › 权限与安全 › 声纹锁 · 默认模型卡（挂在声纹锁配置行上方；高级设置弹窗里同一块，NAMESPACE_EXTRAS）：
 * - 头部一行：默认模型「3D-Speaker CAM++（中文 16k · 192 维 · 27MB）」+ 状态 Tag（已就绪 / 未下载 / 下载中 x% /
 *   下载失败 / 文件不完整 / 加载失败）+ 主动作（下载 / 重试 / 重新下载 / 删除；删除先 Popconfirm）；
 * - 下载中：细进度条 + 已收 / 总 MB · 速度 · 来源（会话进行中注明已限速），校验中单独说明；
 * - 下载失败：先按失败大类（download.errorKind，机器码见 @cpmo/protocol model-download.ts）给一句本地化的
 *   「这是什么、该怎么办」，原始报错作为灰色细节行跟在下面；体积不符 / 加载失败给原因；
 * - 模型文件路径（可复制）+ 自动目录「模型目录留空 = 自动使用此路径」/ 自定义目录「文件需自己放，界面不下载、不删除」；
 * - 当前效果一句话：已生效 / 模式为「拦截」但模型未就绪 → 目前不拦截 / 下载中 → 下完自动生效 / 模式为关闭，模型不会加载。
 * 口径：mode 从关闭切到只观察 / 拦截时服务端自动下载一次（失败等用户点重试）；默认关闭时绝不下载。文案走 m.settings.speakerLock.modelCard。
 * 视图 SpeakerLockModelCardView 纯 props（静态渲染单测），容器 SpeakerLockModelCard 接查询与动作。
 */
import { DeleteOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Popconfirm, Progress, Spin, Tag, Typography, message } from 'antd';
import {
  speakerLockCardState,
  speakerLockDownloadPercent,
  speakerLockEffect,
  speakerLockMb,
  speakerLockMb1,
  speakerLockPrimaryAction,
  useSpeakerLockActions,
  useSpeakerLockStatus,
  type SpeakerLockCardState,
  type SpeakerLockEffect,
} from '../../hooks/useSpeakerLockModel';
import { useMessages, type Messages } from '../../i18n/messages';
import { FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';
import type { SpeakerLockStatus } from '../../types/api';
import { SpeakerVoiceprintCard } from './SpeakerVoiceprintCard';

type CardText = Messages['settings']['speakerLock']['modelCard'];

/** 「未下载」不是错误（默认关闭时本来就没有）：blue；体积不符 orange；失败 red。 */
const STATE_COLOR: Record<SpeakerLockCardState, string> = {
  notDownloaded: 'blue',
  downloading: 'processing',
  downloadFailed: 'red',
  sizeMismatch: 'orange',
  engineFailed: 'red',
  ready: 'green',
};

const EFFECT_COLOR: Record<SpeakerLockEffect, string> = {
  disabled: TEXT_SECONDARY,
  off: TEXT_SECONDARY,
  active: STATUS_OK,
  pendingDownload: TEXT_SECONDARY,
  notReady: STATUS_WARNING,
};

/** 当前效果一句话（纯函数，单测）。 */
export function speakerLockEffectText(status: SpeakerLockStatus, t: CardText): string {
  const effect = speakerLockEffect(status);
  const mode = t.modeShort[status.mode];
  const enforce = status.mode === 'enforce';
  switch (effect) {
    case 'disabled':
      return t.effect.disabled;
    case 'off':
      return t.effect.off(status.model.state !== 'installed' && !status.model.customDir && status.autoDownload);
    case 'active':
      return t.effect.active(mode, enforce);
    case 'pendingDownload':
      return t.effect.pendingDownload(mode, enforce);
    default:
      return t.effect.notReady(mode, enforce);
  }
}

export interface SpeakerLockModelCardViewProps {
  status: SpeakerLockStatus;
  busy: boolean;
  onDownload: (force: boolean) => void;
  onRemove: () => void;
}

export function SpeakerLockModelCardView({ status, busy, onDownload, onRemove }: SpeakerLockModelCardViewProps) {
  const t = useMessages().settings.speakerLock.modelCard;
  const model = status.model;
  const state = speakerLockCardState(status);
  const primary = speakerLockPrimaryAction(status);
  const percent = speakerLockDownloadPercent(status);
  const download = model.download;
  const effect = speakerLockEffect(status);
  const speed = download.bytesPerSecond !== undefined ? (download.bytesPerSecond / 1024 / 1024).toFixed(1) : '';
  const action =
    primary === 'remove' ? (
      <Popconfirm title={t.removeConfirm} onConfirm={onRemove} okButtonProps={{ danger: true }}>
        <Button size="small" danger icon={<DeleteOutlined />} disabled={busy} className="cpm-speaker-model-action" data-action="remove">
          {t.remove}
        </Button>
      </Popconfirm>
    ) : primary !== undefined ? (
      <Button
        size="small"
        type="primary"
        icon={primary === 'download' ? <DownloadOutlined /> : <ReloadOutlined />}
        loading={busy}
        className="cpm-speaker-model-action"
        data-action={primary}
        onClick={() => onDownload(primary === 'redownload')}
      >
        {primary === 'download' ? t.download(speakerLockMb(model.sizeBytes)) : primary === 'retry' ? t.retry : t.redownload}
      </Button>
    ) : null;
  return (
    <Card
      size="small"
      className="cpm-speaker-model-card"
      data-state={state}
      data-effect={effect}
      style={{ margin: '4px 0 10px' }}
      styles={{ body: { padding: '8px 12px' } }}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontWeight: 500 }}>
          <span className="cpm-speaker-model-title">{t.title(model.label, model.dim, speakerLockMb(model.sizeBytes))}</span>
          <Tag color={STATE_COLOR[state]} style={{ margin: 0 }}>
            {state === 'downloading' ? t.downloadingPercent(percent) : t.state[state]}
          </Tag>
        </span>
      }
      extra={action}
    >
      {state === 'downloading' && (
        <div className="cpm-speaker-model-progress" style={{ marginBottom: 4 }}>
          <Progress percent={percent} size="small" status="active" showInfo={false} />
          <div style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>
            {download.phase === 'verifying'
              ? t.verifying
              : t.progress(speakerLockMb1(download.receivedBytes), speakerLockMb1(download.totalBytes), speed, download.source ?? '')}
            {download.limitBytesPerSecond !== undefined && download.phase !== 'verifying' ? ` · ${t.limited}` : ''}
          </div>
        </div>
      )}
      {state === 'downloadFailed' && download.error !== undefined && (
        <div className="cpm-speaker-model-failure" data-kind={download.errorKind ?? 'other'} style={{ marginBottom: 2 }}>
          {/* 先说人话（这是什么、该怎么办），原始报错降级为底下的细节行——否则用户只看到一串技术文字，
              把「清单对不上」当成自己网络的问题（内测反馈 2026-12-18「挂了梯子也下载不了」）。 */}
          <div className="cpm-speaker-model-error" style={{ fontSize: 12, color: STATUS_CRITICAL, wordBreak: 'break-word' }}>
            {t.failureHint[download.errorKind ?? 'other']}
          </div>
          <div
            className="cpm-speaker-model-error-detail"
            style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, wordBreak: 'break-all', lineHeight: '16px' }}
          >
            {t.failed(download.error)}
          </div>
        </div>
      )}
      {state === 'sizeMismatch' && <ErrorLine text={t.sizeMismatch(speakerLockMb1(model.fileBytes ?? 0), speakerLockMb1(model.sizeBytes))} warn />}
      {state === 'engineFailed' && <ErrorLine text={t.engineFailed(status.engine.detail ?? status.unavailable ?? '')} />}
      <div className="cpm-speaker-model-path" data-custom={model.customDir ? '1' : '0'} style={{ fontSize: 12, color: TEXT_SECONDARY, lineHeight: '20px' }}>
        {t.modelFile}{' '}
        <Typography.Text code copyable style={{ fontFamily: FONT_UTILITY, fontSize: 11, wordBreak: 'break-all' }}>
          {model.path}
        </Typography.Text>
        <span> · {model.customDir ? t.customDir : t.autoDir}</span>
      </div>
      <div className="cpm-speaker-model-effect" style={{ fontSize: 12, color: EFFECT_COLOR[effect], lineHeight: '20px' }}>
        {speakerLockEffectText(status, t)}
      </div>
    </Card>
  );
}

function ErrorLine({ text, warn = false }: { text: string; warn?: boolean }) {
  return (
    <div className="cpm-speaker-model-error" style={{ fontSize: 12, color: warn ? STATUS_WARNING : STATUS_CRITICAL, marginBottom: 2, wordBreak: 'break-all' }}>
      {text}
    </div>
  );
}

export function SpeakerLockModelCard() {
  const t = useMessages().settings.speakerLock.modelCard;
  const { data: status, isLoading, error } = useSpeakerLockStatus();
  const actions = useSpeakerLockActions();
  if (isLoading) return <Spin size="small" style={{ display: 'block', margin: '8px auto' }} />;
  if (error !== null || status === undefined) {
    return <Alert type="warning" showIcon message={t.loadFailed} description={error instanceof Error ? error.message : undefined} style={{ margin: '4px 0 10px' }} />;
  }
  const fail = (failure: Error): void => void message.error(failure.message);
  return (
    <>
      <SpeakerLockModelCardView
        status={status}
        busy={actions.download.isPending || actions.remove.isPending}
        onDownload={(force) => actions.download.mutate(force, { onSuccess: () => void message.info(t.downloadStarted), onError: fail })}
        onRemove={() => actions.remove.mutate(undefined, { onSuccess: () => void message.success(t.removed), onError: fail })}
      />
      <SpeakerVoiceprintCard />
    </>
  );
}
