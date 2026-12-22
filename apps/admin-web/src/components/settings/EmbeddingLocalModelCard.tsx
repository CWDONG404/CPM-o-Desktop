/**
 * 设置 › 大搜 · 本机 Embedding 模型卡（挂在 search 配置面下方；安装引导 Embedding 步同一块）：
 * - 头部状态（当前用外部端点 / 模型未下载 / 下载中 / 下载失败 / 不可用 / 已就绪，按配置选中的那一档判断）+ 主动作：
 *   模型缺失时「下载默认模型（约 N MB）」（选中非默认档时「下载所选模型」）、下载失败时「重试下载」；
 *   N 按当前选中档的 sizeBytes 算。其它状态没有主按钮；外部端点方式只给一句说明——切换方式由上方表单的「Embedding 方式」下拉完成，卡里不放切换按钮；
 * - 两档模型逐行：体积 / 维度 / 常驻内存、下载进度条（每秒刷新）、下载 / 重新下载 / 删除（EmbeddingModelRow）；
 * - 向量引擎状态（idle / loading / ready / failed + detail、加载耗时、最近一条耗时）、向量路一句话（语义召回已生效 / 只走关键词全文）、模型目录、模型来源说明。
 * 口径：模型绝不自动下载；没下载 = 记忆检索只走关键词全文匹配，不是错误，文案如实、平和。文案走 useMessages().embedding。
 */
import { ThunderboltOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Space, Spin, Tag, Typography, message } from 'antd';
import {
  embeddingCardState,
  embeddingMb,
  embeddingPrimaryAction,
  selectedEmbeddingModel,
  useEmbeddingActions,
  useEmbeddingStatus,
  type EmbeddingCardState,
} from '../../hooks/useEmbeddingLocal';
import { useMessages } from '../../i18n/messages';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import type { SearchEmbeddingStatus } from '../../types/api';
import { EmbeddingModelRow } from './EmbeddingModelRow';

/** 默认档（与 core searchConfigSpec.defaults.localModel 一致）：主按钮文案「下载默认模型」只对它说。 */
const DEFAULT_LOCAL_MODEL = 'multilingual-e5-small';

/** 「模型未下载」不是错误：用 blue（信息）而不是 orange（警告），与口径「如实、平和」一致。 */
const STATE_COLOR: Record<EmbeddingCardState, string | undefined> = {
  remote: undefined,
  notDownloaded: 'blue',
  downloading: 'processing',
  downloadFailed: 'red',
  failed: 'red',
  ready: 'green',
};

export function EmbeddingLocalModelCard() {
  const m = useMessages();
  const t = m.embedding.card;
  const { data: status, isLoading, error } = useEmbeddingStatus();
  const actions = useEmbeddingActions();
  if (isLoading) return <Spin style={{ display: 'block', margin: '24px auto' }} />;
  if (error !== null || status === undefined) return <Alert type="warning" showIcon message={t.loadFailed} description={error instanceof Error ? error.message : undefined} />;

  const state = embeddingCardState(status);
  const selected = selectedEmbeddingModel(status);
  const primary = embeddingPrimaryAction(state);
  const pending = actions.download.isPending || actions.remove.isPending;
  const fail = (failure: Error): void => void message.error(failure.message);
  const startDownload = (id: string, force: boolean): void => {
    actions.download.mutate({ id, force }, { onSuccess: () => void message.info(t.downloadStarted), onError: fail });
  };
  const mb = selected !== undefined ? embeddingMb(selected.sizeBytes) : 0;
  const primaryLabel = primary === 'retry' ? t.retryDownload : selected?.id === DEFAULT_LOCAL_MODEL ? t.downloadDefault(mb) : t.downloadSelected(mb);

  return (
    <Card
      className="cpm-embedding-local-card"
      data-state={state}
      style={{ marginTop: 16 }}
      title={
        <Space>
          {t.title}
          <Tag color={STATE_COLOR[state]}>{t.state[state]}</Tag>
        </Space>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginTop: -4 }}>
        {t.intro}
      </Typography.Paragraph>
      {state === 'remote' && (
        <Typography.Paragraph className="cpm-embedding-remote" type="secondary" style={{ fontSize: 12 }}>
          {t.remoteNote}
        </Typography.Paragraph>
      )}
      {primary !== undefined && selected !== undefined && (
        <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <Button
            className="cpm-embedding-primary"
            data-action={primary}
            type="primary"
            icon={<ThunderboltOutlined />}
            loading={actions.download.isPending}
            disabled={pending}
            onClick={() => startDownload(selected.id, false)}
          >
            {primaryLabel}
          </Button>
          {primary === 'download' && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {t.skipHint}
            </Typography.Text>
          )}
        </div>
      )}
      <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginBottom: 2 }}>{t.models}</div>
      {status.models.map((model) => (
        <EmbeddingModelRow
          key={model.id}
          model={model}
          selected={model.id === status.localModel}
          active={model.id === status.localModel && status.provider === 'local' && model.installed}
          busy={pending}
          onDownload={(force) => startDownload(model.id, force)}
          onRemove={() => actions.remove.mutate(model.id, { onSuccess: () => void message.success(t.removed), onError: fail })}
        />
      ))}
      <EngineLine status={status} />
      <div className="cpm-embedding-vector" data-vector={status.vectorEnabled ? '1' : '0'} style={{ marginTop: 6, fontSize: 12, color: TEXT_SECONDARY }}>
        {status.vectorEnabled ? t.vector.on : t.vector.off}
      </div>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 4 }}>
        {t.dir}
        <Typography.Text code copyable style={{ fontFamily: FONT_UTILITY, fontSize: 11 }}>
          {status.modelsRoot}
        </Typography.Text>
      </Typography.Paragraph>
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
        {t.source}
      </Typography.Paragraph>
    </Card>
  );
}

/** 向量引擎状态 + 加载耗时 + 最近一条向量化耗时。 */
function EngineLine({ status }: { status: SearchEmbeddingStatus }) {
  const t = useMessages().embedding.card;
  const engine = status.engine;
  const stateText =
    engine.state === 'failed' ? t.engine.failed(engine.detail ?? '') : engine.state === 'ready' ? t.engine.ready : engine.state === 'loading' ? t.engine.loading : t.engine.idle;
  const parts = [stateText];
  if (engine.loadMs !== undefined) parts.push(t.engine.loadMs(engine.loadMs));
  if (engine.lastEmbedMs !== undefined) parts.push(t.engine.lastEmbed(engine.lastEmbedMs));
  return (
    <div className="cpm-embedding-engine" data-state={engine.state} style={{ marginTop: 10, fontSize: 12, color: TEXT_SECONDARY }}>
      <Typography.Text strong style={{ fontSize: 12 }}>
        {t.engine.title}
      </Typography.Text>
      {parts.join(' · ')}
    </div>
  );
}
