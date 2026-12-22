/**
 * 设置 › 语音转写 · 本机模型卡片（挂在 asr 配置面下方）：
 * - 头部状态（已关闭 / 当前用外部服务 / 外部服务转写失败 / 模型未下载 / 下载中 / 下载失败 / 不可用 / 已就绪）+ 主动作：
 *   关掉时「开启本机语音转写」、外部方式时「改用本机转写」（都写 enabled=true + provider=local，模型没下就开始下）、
 *   本机方式模型缺失时「现在下载 / 重试下载」（默认开启后模型缺失会在后台自动下载，这里只是可以手动提前 / 重试）；
 *   需下载多少 MB 按 auto 实际选中的模型算；
 * - 外部方式：最近一次外部转写失败的时间 / 大类 / 原因、是否已自动改用本机（RemoteHealthBlock）——不再只是静默写 none；
 * - 两个离线模型逐行：体积 / 常驻内存 / 标点、下载进度条（每秒刷新，会话进行中显示限速）、下载 / 重新下载 / 删除（AsrModelRow）；
 * - 边说边出字：流式模型一行（同样可下载 / 删除）+ 现状一句话（StreamingLine：生效 / 等模型 / 关着 / 外部方式不支持 / 不可用）；
 * - 识别线程状态、最近一句耗时、线程数与空闲释放、模型目录、模型来源说明。
 * 开关 / 方式由配置文件提供时置灰并给出文件指路（配置文件 > 设置页）。文案走 useMessages().asr。
 */
import { ThunderboltOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Space, Spin, Tag, Tooltip, Typography, message } from 'antd';
import { useConfig } from '../../hooks/useConfig';
import { asrMb, asrRemoteFailing, effectiveAsrModel, useAsrLocalActions, useAsrStatus } from '../../hooks/useAsrLocal';
import { intlTag, useLocale } from '../../i18n/locale';
import { useMessages, type Messages } from '../../i18n/messages';
import { FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import type { AsrLocalModelInfo, AsrModelVerifyResult, AsrStatus } from '../../types/api';
import { fileLockHint } from '../ConfigForm';
import { AsrModelRow } from './AsrModelRow';

export type AsrCardState = 'off' | 'remote' | 'remoteFailing' | 'notDownloaded' | 'downloading' | 'downloadFailed' | 'failed' | 'ready';

const STATE_COLOR: Record<AsrCardState, string | undefined> = {
  off: undefined,
  remote: undefined,
  remoteFailing: 'orange',
  notDownloaded: 'orange',
  downloading: 'processing',
  downloadFailed: 'red',
  failed: 'red',
  ready: 'green',
};

/** 卡片 / 清单的主动作：开启本机、改用本机（都走 enableLocal）、手动下载 / 重试（走 download）；没有动作时 undefined。 */
export type AsrPrimaryAction = 'enable' | 'switchLocal' | 'download' | 'retry';

export function asrPrimaryAction(state: AsrCardState): AsrPrimaryAction | undefined {
  switch (state) {
    case 'off':
      return 'enable';
    case 'remote':
    case 'remoteFailing':
      return 'switchLocal';
    case 'notDownloaded':
      return 'download';
    case 'downloadFailed':
      return 'retry';
    default:
      return undefined;
  }
}

const GB = 1024 ** 3;
/** 与 core local-models.ts 的 auto 阈值一致：≤8GB 选 Paraformer。 */
const LOW_MEMORY_BYTES = 8.5 * GB;

export function asrCardState(status: AsrStatus): AsrCardState {
  if (!status.enabled) return 'off';
  if (status.provider !== 'local') return asrRemoteFailing(status) ? 'remoteFailing' : 'remote';
  const model = effectiveAsrModel(status);
  if (model?.download.phase === 'downloading' || model?.download.phase === 'verifying') return 'downloading';
  if (model?.installed !== true) return model?.download.phase === 'error' ? 'downloadFailed' : 'notDownloaded';
  if (status.engine.state === 'failed') return 'failed';
  return 'ready';
}

/** 校验未通过的一句话原因（取第一个不对的文件；全部通过返回 undefined）。 */
export function asrVerifyProblemText(result: AsrModelVerifyResult, t: Messages['asr']['card']): string | undefined {
  if (result.ok) return undefined;
  const bad = result.files.find((file) => file.state !== 'ok') ?? result.files[0];
  if (bad === undefined) return undefined;
  if (bad.state === 'size') return t.verifyProblem.size(bad.rel, asrMb(bad.size ?? 0), asrMb(bad.expectedSize));
  if (bad.state === 'sha256') return t.verifyProblem.sha256(bad.rel);
  return t.verifyProblem.missing(bad.rel);
}

/** 模型显示名（按当前语言；服务端回中文原文，m.asr.modelNames 覆盖）。 */
export function asrModelLabel(m: Messages, model: AsrLocalModelInfo): string {
  return (m.asr.modelNames as Record<string, { label: string } | undefined>)[model.id]?.label ?? model.label;
}

export function AsrLocalModelCard() {
  const m = useMessages();
  const t = m.asr.card;
  const { data: status, isLoading, error } = useAsrStatus();
  const { data: config } = useConfig('asr');
  const actions = useAsrLocalActions();
  if (isLoading) return <Spin style={{ display: 'block', margin: '24px auto' }} />;
  if (error !== null || status === undefined) return <Alert type="warning" showIcon message={t.loadFailed} description={error instanceof Error ? error.message : undefined} />;

  const state = asrCardState(status);
  const effective = effectiveAsrModel(status);
  const primary = asrPrimaryAction(state);
  const configAction = primary === 'enable' || primary === 'switchLocal';
  const lockHint = configAction ? fileLockHint(config, ['enabled', 'provider']) : undefined;
  const pending = actions.download.isPending || actions.remove.isPending || actions.enableLocal.isPending;
  const fail = (failure: Error): void => void message.error(failure.message);
  const verify = (model: AsrLocalModelInfo): void => {
    actions.verify.mutate(model.id, {
      onSuccess: (result) => {
        const label = asrModelLabel(m, model);
        if (result.ok) void message.success(t.verifyOk(label));
        else void message.error(t.verifyFailed(label, asrVerifyProblemText(result, t) ?? ''));
      },
      onError: fail,
    });
  };
  const verifyingId = actions.verify.isPending ? actions.verify.variables : undefined;
  const run = (): void => {
    if (effective === undefined) return;
    if (configAction) {
      actions.enableLocal.mutate(undefined, {
        onSuccess: (next) => void message.success(effectiveAsrModel(next)?.installed === true ? (primary === 'switchLocal' ? t.switched : t.enabled) : t.downloadStarted),
        onError: fail,
      });
      return;
    }
    actions.download.mutate({ id: effective.id }, { onSuccess: () => void message.info(t.downloadStarted), onError: fail });
  };
  const mb = effective !== undefined ? asrMb(effective.sizeBytes) : 0;
  const installed = effective?.installed === true;
  const primaryLabel =
    primary === 'enable'
      ? installed
        ? t.enableInstalled
        : t.enable(mb)
      : primary === 'switchLocal'
        ? installed
          ? t.switchLocalInstalled
          : t.switchLocal(mb)
        : primary === 'retry'
          ? t.retryDownload
          : t.downloadNow(mb);

  return (
    <Card
      className="cpm-asr-local-card"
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
      {(state === 'remote' || state === 'remoteFailing') && <RemoteHealthBlock status={status} />}
      {primary !== undefined && effective !== undefined && (
        <div style={{ marginBottom: 12 }}>
          <Tooltip title={lockHint}>
            <Button
              className="cpm-asr-primary"
              data-action={primary}
              type="primary"
              icon={<ThunderboltOutlined />}
              loading={configAction ? actions.enableLocal.isPending : actions.download.isPending}
              disabled={lockHint !== undefined || pending}
              onClick={run}
            >
              {primaryLabel}
            </Button>
          </Tooltip>
          {primary === 'download' && status.autoDownload && (
            <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
              {t.autoDownloadHint}
            </Typography.Text>
          )}
        </div>
      )}
      {status.totalMemoryBytes <= LOW_MEMORY_BYTES && status.localModel === 'auto' && (
        <Typography.Paragraph type="secondary" style={{ fontSize: 12 }}>
          {t.lowMemory(Math.round(status.totalMemoryBytes / GB))}
        </Typography.Paragraph>
      )}
      <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginBottom: 2 }}>{t.models}</div>
      {status.models.map((model) => (
        <AsrModelRow
          key={model.id}
          model={model}
          selected={model.id === status.effectiveModelId}
          active={status.enabled && status.provider === 'local'}
          recommended={model.id === status.autoModelId}
          busy={pending}
          onDownload={(force) =>
            actions.download.mutate({ id: model.id, force }, { onSuccess: () => void message.info(t.downloadStarted), onError: fail })
          }
          onRemove={() => actions.remove.mutate(model.id, { onSuccess: () => void message.success(t.removed), onError: fail })}
          onVerify={() => verify(model)}
          verifying={verifyingId === model.id}
        />
      ))}
      <EngineLine status={status} />
      <div style={{ fontSize: 12, color: TEXT_SECONDARY, marginTop: 14, marginBottom: 2 }}>{t.streaming.title}</div>
      <AsrModelRow
        model={status.streaming.model}
        selected={status.streaming.enabled}
        active={status.streaming.active}
        recommended={false}
        busy={pending}
        onDownload={(force) =>
          actions.download.mutate({ id: status.streaming.model.id, force }, { onSuccess: () => void message.info(t.downloadStarted), onError: fail })
        }
        onRemove={() => actions.remove.mutate(status.streaming.model.id, { onSuccess: () => void message.success(t.removed), onError: fail })}
        onVerify={() => verify(status.streaming.model)}
        verifying={verifyingId === status.streaming.model.id}
      />
      <StreamingLine status={status} />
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

/** 外部方式的运行状况：最近一次失败（时间 · 大类 + 原始报错）与回退本机的情况；没有失败时一句话说明。 */
export function RemoteHealthBlock({ status }: { status: AsrStatus }) {
  const t = useMessages().asr.card.remote;
  const locale = useLocale();
  const remote = status.remote;
  const failure = remote.lastFailure;
  const fallback = !remote.fallbackEnabled ? t.fallbackOff : !remote.fallbackReady ? t.fallbackNoModel : remote.fallbacks > 0 ? t.fallbackActive(remote.fallbacks) : t.fallbackReady;
  if (failure === undefined || !asrRemoteFailing(status)) {
    return (
      <Typography.Paragraph type="secondary" className="cpm-asr-remote" data-failing="0" style={{ fontSize: 12 }}>
        {remote.successes > 0 ? t.healthy(remote.successes) : t.using} {remote.fallbackEnabled && remote.fallbackReady ? t.fallbackReady : ''}
      </Typography.Paragraph>
    );
  }
  const when = new Date(failure.at).toLocaleString(intlTag(locale));
  const kind = (t.kinds as Record<string, string | undefined>)[failure.kind] ?? failure.kind;
  return (
    <Alert
      className="cpm-asr-remote"
      data-failing="1"
      type="warning"
      showIcon
      style={{ marginBottom: 12 }}
      message={t.lastFailure(when, kind)}
      description={
        <div style={{ fontSize: 12 }}>
          <div style={{ fontFamily: FONT_UTILITY, wordBreak: 'break-all' }}>{failure.error}</div>
          <div style={{ marginTop: 4 }}>{fallback}</div>
        </div>
      }
    />
  );
}

/** 边说边出字（两遍式）的现状一句话：开着且生效 / 等模型下完 / 关着 / 外部方式不支持 / 流式线程不可用。 */
export function asrStreamingState(status: AsrStatus): 'active' | 'waiting' | 'off' | 'remote' | 'failed' {
  if (!status.enabled || !status.streaming.enabled) return 'off';
  if (status.provider !== 'local') return 'remote';
  if (status.streaming.engine.state === 'failed') return 'failed';
  return status.streaming.active ? 'active' : 'waiting';
}

function StreamingLine({ status }: { status: AsrStatus }) {
  const t = useMessages().asr.card.streaming;
  const state = asrStreamingState(status);
  const text = state === 'failed' ? t.failed(status.streaming.engine.detail ?? '') : t[state];
  return (
    <div className="cpm-asr-streaming" data-state={state} style={{ marginTop: 6, fontSize: 12, color: TEXT_SECONDARY }}>
      {text}
    </div>
  );
}

/** 识别线程状态 + 最近一句耗时 + 线程数 / 空闲释放。 */
function EngineLine({ status }: { status: AsrStatus }) {
  const t = useMessages().asr.card;
  const engine = status.engine;
  const stateText =
    engine.state === 'failed' ? t.engine.failed(engine.detail ?? '') : engine.state === 'ready' ? t.engine.ready : engine.state === 'loading' ? t.engine.loading : t.engine.idle;
  const parts = [stateText, t.threads(status.threads), t.idleRelease(engine.idleReleaseMinutes)];
  if (engine.lastAudioMs !== undefined && engine.lastDecodeMs !== undefined) parts.push(t.lastDecode((engine.lastAudioMs / 1000).toFixed(1), engine.lastDecodeMs));
  return (
    <div style={{ marginTop: 10, fontSize: 12, color: TEXT_SECONDARY }}>
      <Typography.Text strong style={{ fontSize: 12 }}>
        {t.engine.title}
      </Typography.Text>
      {parts.join(' · ')}
    </div>
  );
}
