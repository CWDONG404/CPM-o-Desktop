/**
 * 本机 Embedding 模型卡里的一行：模型名 / 体积 / 维度 / 常驻内存、已下载 / 未下载、已选中 / 正在使用，下载进度条，
 * 与「下载 / 重新下载 / 删除」。左列信息、右列按钮（窄屏不错位）；模型名按当前语言（服务端回中文原文，m.embedding.modelNames 覆盖）。
 * 下载失败给原因 + 重试；校验中单独说明；删除先 Popconfirm 确认。文案走 useMessages().embedding。
 */
import { DeleteOutlined, DownloadOutlined, ReloadOutlined } from '@ant-design/icons';
import { Button, Popconfirm, Progress, Space, Tag, Typography } from 'antd';
import { embeddingDownloadPercent, embeddingMb } from '../../hooks/useEmbeddingLocal';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';
import type { EmbeddingLocalModelInfo } from '../../types/api';

export interface EmbeddingModelRowProps {
  model: EmbeddingLocalModelInfo;
  /** 配置里选中的那一档（status.localModel）。 */
  selected: boolean;
  /** 选中且方式是本机且已下载：引擎实际在用它。 */
  active: boolean;
  busy: boolean;
  onDownload: (force: boolean) => void;
  onRemove: () => void;
}

export function EmbeddingModelRow({ model, selected, active, busy, onDownload, onRemove }: EmbeddingModelRowProps) {
  const m = useMessages();
  const t = m.embedding.card;
  const label = (m.embedding.modelNames as Record<string, string | undefined>)[model.id] ?? model.label;
  const phase = model.download.phase;
  const downloading = phase === 'downloading' || phase === 'verifying';
  const speed = model.download.bytesPerSecond !== undefined ? (model.download.bytesPerSecond / 1024 / 1024).toFixed(1) : '';
  return (
    <div className="cpm-embedding-model" data-model={model.id} data-installed={model.installed ? '1' : '0'} style={{ padding: '10px 0', borderTop: `1px solid ${BORDER_SUBTLE}` }}>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 12, alignItems: 'start' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <Typography.Text strong>{label}</Typography.Text>
            {selected && (
              <Tag color="blue" style={{ margin: 0 }}>
                {active ? t.inUse : t.selected}
              </Tag>
            )}
            <Tag color={model.installed ? 'green' : undefined} style={{ margin: 0 }}>
              {model.installed ? t.installed : t.notInstalled}
            </Tag>
          </div>
          <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginTop: 2 }}>{[t.size(embeddingMb(model.sizeBytes)), t.dim(model.dim), t.resident(model.residentMb)].join(' · ')}</div>
        </div>
        <Space size={6}>
          {!model.installed && !downloading && (
            <Button size="small" data-action="download" type={selected ? 'primary' : 'default'} icon={<DownloadOutlined />} loading={busy} onClick={() => onDownload(false)}>
              {phase === 'error' ? t.retry : t.download}
            </Button>
          )}
          {model.installed && !downloading && (
            <Button size="small" data-action="redownload" icon={<ReloadOutlined />} disabled={busy} onClick={() => onDownload(true)}>
              {t.redownload}
            </Button>
          )}
          {(model.installed || downloading || model.download.receivedBytes > 0) && (
            <Popconfirm title={t.removeConfirm(label)} onConfirm={onRemove} okButtonProps={{ danger: true }}>
              <Button size="small" data-action="remove" danger icon={<DeleteOutlined />} disabled={busy}>
                {t.remove}
              </Button>
            </Popconfirm>
          )}
        </Space>
      </div>
      {downloading && (
        <div className="cpm-embedding-progress" style={{ marginTop: 6 }}>
          <Progress percent={embeddingDownloadPercent(model)} size="small" status="active" />
          <div style={{ fontSize: 11, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>
            {phase === 'verifying' ? t.verifying : t.progress(embeddingMb(model.download.receivedBytes), embeddingMb(model.download.totalBytes), speed, model.download.source ?? '')}
          </div>
        </div>
      )}
      {phase === 'error' && model.download.error !== undefined && (
        <div className="cpm-embedding-error" style={{ fontSize: 12, color: STATUS_CRITICAL, marginTop: 4, wordBreak: 'break-all' }}>
          {t.failed(model.download.error)}
        </div>
      )}
    </div>
  );
}
