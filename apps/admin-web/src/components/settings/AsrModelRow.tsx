/**
 * 本机转写模型卡片里的一行：模型名 / 体积 / 常驻内存 / 是否带标点 / 语种、下载进度条，与「下载 / 重新下载 / 删除」。
 * 左列信息、右列按钮（窄屏不错位）；模型名与语种按当前语言（服务端回中文原文，m.asr.modelNames 覆盖）。
 * 下载失败给中文原因 + 重试；语音会话进行中下载限速时在进度下注明；删除先确认。文案走 useMessages().asr。
 */
import { DeleteOutlined, DownloadOutlined, ReloadOutlined, SafetyCertificateOutlined } from '@ant-design/icons';
import { Button, Popconfirm, Progress, Space, Tag, Typography } from 'antd';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';
import type { AsrLocalModelInfo } from '../../types/api';
import { asrDownloadPercent, asrMb } from '../../hooks/useAsrLocal';

export interface AsrModelRowProps {
  model: AsrLocalModelInfo;
  /** 实际会用的那个（auto 已解析）。 */
  selected: boolean;
  /** 本机转写已启用（选中的模型此时才算「正在使用」）。 */
  active: boolean;
  recommended: boolean;
  busy: boolean;
  onDownload: (force: boolean) => void;
  onRemove: () => void;
  /** 按 SHA256 校验盘上模型文件（已下载的模型才有）。 */
  onVerify?: () => void;
  verifying?: boolean;
}

export function AsrModelRow({ model, selected, active, recommended, busy, onDownload, onRemove, onVerify, verifying = false }: AsrModelRowProps) {
  const m = useMessages();
  const t = m.asr.card;
  const names = (m.asr.modelNames as Record<string, { label: string; languages: string } | undefined>)[model.id];
  const label = names?.label ?? model.label;
  const phase = model.download.phase;
  const downloading = phase === 'downloading' || phase === 'verifying';
  const speed = model.download.bytesPerSecond !== undefined ? (model.download.bytesPerSecond / 1024 / 1024).toFixed(1) : '';
  const limit = model.download.limitBytesPerSecond !== undefined ? (model.download.limitBytesPerSecond / 1024 / 1024).toFixed(1).replace(/\.0$/, '') : undefined;
  return (
    <div className="cpm-asr-model" data-model={model.id} data-installed={model.installed ? '1' : '0'} style={{ padding: '10px 0', borderTop: `1px solid ${BORDER_SUBTLE}` }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'start' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Typography.Text strong>{label}</Typography.Text>
            {selected && <Tag color="blue" style={{ margin: 0 }}>{active ? t.inUse : t.selected}</Tag>}
            {recommended && !selected && <Tag style={{ margin: 0 }}>{t.recommended}</Tag>}
            <Tag color={model.installed ? 'green' : undefined} style={{ margin: 0 }}>
              {model.installed ? t.installed : t.notInstalled}
            </Tag>
          </div>
          <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginTop: 2 }}>
            {[t.size(asrMb(model.sizeBytes)), t.resident(model.residentMb), model.punctuation ? t.punctuation : t.noPunctuation, names?.languages ?? model.languages].join(' · ')}
          </div>
        </div>
        <Space size={6}>
          {!model.installed && !downloading && (
            <Button size="small" type={selected ? 'primary' : 'default'} icon={<DownloadOutlined />} loading={busy} onClick={() => onDownload(false)}>
              {phase === 'error' ? t.retry : t.download}
            </Button>
          )}
          {model.installed && !downloading && onVerify !== undefined && (
            <Button size="small" icon={<SafetyCertificateOutlined />} loading={verifying} disabled={busy} onClick={onVerify}>
              {verifying ? t.verifyingFile : t.verify}
            </Button>
          )}
          {model.installed && !downloading && (
            <Button size="small" icon={<ReloadOutlined />} disabled={busy || verifying} onClick={() => onDownload(true)}>
              {t.redownload}
            </Button>
          )}
          {(model.installed || downloading || model.download.receivedBytes > 0) && (
            <Popconfirm title={t.removeConfirm(label)} onConfirm={onRemove} okButtonProps={{ danger: true }}>
              <Button size="small" danger icon={<DeleteOutlined />} disabled={busy}>
                {t.remove}
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>
      {downloading && (
        <div style={{ marginTop: 6 }}>
          <Progress percent={asrDownloadPercent(model)} size="small" status="active" />
          <div style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>
            {phase === 'verifying' ? t.verifying : t.progress(asrMb(model.download.receivedBytes), asrMb(model.download.totalBytes), speed, model.download.source ?? '')}
          </div>
          {phase === 'downloading' && limit !== undefined && (
            <div className="cpm-asr-limited" style={{ fontSize: 11, color: TEXT_SECONDARY }}>
              {t.limited(limit)}
            </div>
          )}
        </div>
      )}
      {phase === 'error' && model.download.error !== undefined && (
        <div style={{ fontSize: 12, color: STATUS_CRITICAL, marginTop: 4, wordBreak: 'break-all' }}>{t.failed(model.download.error)}</div>
      )}
    </div>
  );
}
