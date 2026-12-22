/**
 * 语音模型链路状态条（开始页 / 对话页）：只呈现真实状态和原因，判定统一走 useVoiceLink。
 *
 * - 未配置：黄色提示「语音模型未配置」+「去设置」（直达设置 › 模型与端点 › 前台语音模型，落到端点字段）；
 *   hideUnconfigured 时该态不渲染（开始页已有「还不能开始：…未就绪」一行提示列出同一条，避免重复）；
 * - 未配置且服务端指明了出错字段（session.state.errorField，端点填了、某一项用不了，如 v4 参考音频读不出来）：
 *   黄色提示「参考音频不可用 / 语音模型配置有误」+ 服务端原因原文 +「去设置」（深链到该字段）；hideUnconfigured 也照样渲染
 *   （就绪清单只看端点填没填，这一档清单里看不出来）；
 * - 连不上 / 被关闭 / 通道被占用：红色「连不上语音模型」+ 服务端给的真实原因 +「重试」「看详情」；原因是证书校验没通过（自签 / 内网 CA）时
 *   「看详情」换成「去设置」，深链到「跳过 TLS 证书校验」（/settings?ns=o5-adapter&field=tlsInsecureSkipVerify，打开分区「高级设置」并高亮）；
 * - 会话切换：持续显示加载图标与输入暂停提示，包括 problemsOnly 模式；新会话就绪后移除。
 * - 网关排队中（WS 已连上、模型侧 backendPhase=queued）：信息条「排队中（第 N 位，共 M 人，预计约 X 分钟）」+ 排队编号 +
 *   「取消排队」（problemsOnly 时也渲染——排队要让人看见、能放弃）；
 * - 已配置 / 已连接：一条信息条标明端点（problemsOnly 时不渲染——对话页只在出问题时占位）。
 * 「重试」= 带当前静音与视频意图断开重连（真去连，失败照样如实报错，不回落）；「取消排队」= 结束这次会话（同语音栏的结束：
 * 模型连接随之断开，网关取消这次排队）——会话切换中排的队 / 有后台任务在跑时不给（见 voiceLinkQueueCancelable）。
 */
import { useState } from 'react';
import { Alert, Button, Space, Typography } from 'antd';
import { LoadingOutlined } from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { useQueueCancel, useVoiceLink, voiceLinkLabel, type VoiceLinkInfo } from '../../hooks/useVoiceLink';
// O5_SETTINGS_PATH = 语音模型配置面（设置 › 模型与端点 › 前台语音模型，落到端点字段）：看详情 / 未配置「去设置」的落点——这里能改端点、
// 测试连接、拉取部署原生配方；服务端指明了出错字段时「去设置」改走 voiceLinkSettingsPath 深链到那个字段
import { O5_SETTINGS_PATH, voiceLinkCertProblem, voiceLinkReasonPrefixes, voiceLinkSettingsPath, voiceLinkSourceLabel } from '../../store/voiceLink';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { useMessages, type Messages } from '../../i18n/messages';
import { FONT_UTILITY } from '../../theme/tokens';

/** 紧凑形态的提示条（开始页）：小字、窄内边距。 */
const COMPACT_ALERT_STYLE = { padding: '6px 10px', fontSize: 12 } as const;

/**
 * 原因原文若以标题同名前缀开头（「连不上语音模型：…」），描述里去掉前缀免得重复。
 * 服务端原文是中文，所以同时按当前语言标题与基准语言（zh-CN）标题两种前缀识别。
 */
function reasonDetail(reason: string | undefined, labels: readonly string[]): string | undefined {
  if (reason === undefined) return undefined;
  for (const label of labels) {
    const prefix = `${label}：`;
    if (reason.startsWith(prefix)) return reason.slice(prefix.length);
  }
  return reason;
}

export function LinkStatusBar({
  compact = false,
  problemsOnly = false,
  hideUnconfigured = false,
}: {
  /** 紧凑形态（小字、无 icon 描述行）。 */
  compact?: boolean;
  /** 只在需要处理（未配置 / 连接失败）、网关排队或输入暂停时渲染。 */
  problemsOnly?: boolean;
  /** 「端点没填」的未配置态不渲染（页面上另有就绪清单承接这一条时用；服务端指明出错字段的未配置、连接失败态照旧）。 */
  hideUnconfigured?: boolean;
}) {
  const navigate = useNavigate();
  const m = useMessages();
  const link = useVoiceLink();
  const status = useInteractionSessionStore((state) => state.status);
  const muted = useInteractionSessionStore((state) => state.muted);
  const videoSource = useInteractionSessionStore((state) => state.videoSource);
  const reconnect = useInteractionSessionStore((state) => state.reconnect);
  const queueCancel = useQueueCancel(link);
  const [retrying, setRetrying] = useState(false);
  const compactStyle = compact ? COMPACT_ALERT_STYLE : undefined;
  const endpoint = (
    <Typography.Text style={{ fontFamily: FONT_UTILITY, fontSize: compact ? 11 : 12, wordBreak: 'break-all' }}>{link.target}</Typography.Text>
  );

  const retry = (): void => {
    setRetrying(true);
    // 重连沿用当前静音与视频意图（本地视频源已开 → video 模式会话，采集保留过桥）
    void reconnect({ muteOnConnect: muted, video: videoSource !== null }).finally(() => setRetrying(false));
  };

  if (link.state === 'unconfigured') {
    // 服务端指明了出错字段（端点填了、某一项用不了，如 v4 参考音频读不出来）：开始页也要显示——
    // hideUnconfigured 只去重「端点没填」那条（就绪清单列的是它），这一档清单里看不出来
    const misconfigured = link.errorField !== undefined;
    if (hideUnconfigured && !misconfigured) return null;
    return (
      <Alert
        type="warning"
        showIcon
        style={compactStyle}
        message={misconfigured ? voiceLinkLabel(link) : m.shell.voiceLink.label.unconfigured}
        description={
          misconfigured ? (
            <div style={{ overflowWrap: 'anywhere' }}>{reasonDetail(link.reason, voiceLinkReasonPrefixes(link)) ?? m.shell.linkStatus.misconfiguredHint}</div>
          ) : (
            m.shell.linkStatus.unconfiguredHint
          )
        }
        action={
          <Button size="small" type="primary" onClick={() => navigate(voiceLinkSettingsPath(link))}>
            {m.common.goSettings}
          </Button>
        }
      />
    );
  }

  if (link.state === 'failed') {
    const label = voiceLinkLabel(link);
    // 原因是证书校验没通过（自签 / 内网 CA）：「看详情」换成「去设置」，直达「跳过 TLS 证书校验」开关（voiceLinkSettingsPath）
    const certProblem = voiceLinkCertProblem(link);
    return (
      <Alert
        type="error"
        showIcon
        style={compactStyle}
        message={label}
        description={
          <>
            <div>{reasonDetail(link.reason, [label, voiceLinkSourceLabel(link)])}</div>
            {link.target !== '' && <div style={{ marginTop: 4 }}>{m.shell.linkStatus.modelEndpoint}{endpoint}</div>}
          </>
        }
        action={
          <Space direction="vertical" size={6}>
            {status !== 'idle' && (
              <Button size="small" type="primary" loading={retrying} onClick={retry}>
                {m.common.retry}
              </Button>
            )}
            <Button size="small" data-action={certProblem ? 'tls-settings' : 'details'} onClick={() => navigate(certProblem ? voiceLinkSettingsPath(link) : O5_SETTINGS_PATH)}>
              {certProblem ? m.common.goSettings : m.common.details}
            </Button>
          </Space>
        }
      />
    );
  }

  if (link.state === 'connecting' && link.switching) {
    return (
      <Alert
        type="info"
        showIcon
        icon={<LoadingOutlined spin />}
        role="status"
        aria-live="polite"
        data-session-switching
        style={compactStyle}
        message={voiceLinkLabel(link)}
      />
    );
  }

  if (link.state === 'connecting' && link.phase === 'queued') {
    return (
      <LinkQueueNoticeView
        link={link}
        words={m.shell.linkStatus}
        compact={compact}
        {...(queueCancel.cancelable ? { onCancel: queueCancel.cancel } : {})}
      />
    );
  }

  // 已分配 worker、语音模型还在建会话（init 预填 system：semantic-v4 实测十几到二十几秒）：
  // 这档也要让人看见——此时麦克风与其它操作都禁着（语音栏只留「结束会话」），不说一声用户会以为卡死了。
  if (link.state === 'connecting' && link.phase === 'preparing') {
    return (
      <Alert
        type="info"
        showIcon
        icon={<LoadingOutlined spin />}
        role="status"
        aria-live="polite"
        data-model-preparing
        style={compactStyle}
        message={voiceLinkLabel(link)}
        description={<span style={compact ? { fontSize: 11 } : undefined}>{m.shell.linkStatus.preparingHint}</span>}
      />
    );
  }

  if (problemsOnly || link.state === 'loading') return null;
  return (
    <Alert
      type="info"
      showIcon={!compact}
      style={compactStyle}
      message={<span style={compact ? { fontSize: 12 } : undefined}>{voiceLinkLabel(link)}</span>}
      description={endpoint}
    />
  );
}

/**
 * 网关排队提示（纯视图，无 hook——单测直接调它拿元素树）：标题 = 「排队中（第 N 位，共 M 人，预计约 X 分钟）」，
 * 说明 = 轮到时自动连上 + 排队编号（网关给了才有）；onCancel 不给 = 不出「取消排队」（见 voiceLinkQueueCancelable）。
 * role=status + aria-live=polite：排队进度每几秒变一次，读屏只在空闲时播报（antd Alert 默认 role=alert 会打断）。
 */
export function LinkQueueNoticeView({
  link,
  words,
  compact = false,
  onCancel,
}: {
  link: VoiceLinkInfo;
  words: Messages['shell']['linkStatus'];
  compact?: boolean;
  onCancel?: () => void;
}) {
  return (
    <Alert
      type="info"
      showIcon
      role="status"
      aria-live="polite"
      style={compact ? COMPACT_ALERT_STYLE : undefined}
      message={voiceLinkLabel(link)}
      description={
        <>
          <div>{words.queueHint}</div>
          {link.queueTicketId !== undefined && (
            <div style={{ marginTop: 4, fontFamily: FONT_UTILITY, fontSize: compact ? 11 : 12, overflowWrap: 'anywhere' }}>
              {words.queueTicket(link.queueTicketId)}
            </div>
          )}
        </>
      }
      action={
        onCancel !== undefined ? (
          <Button size="small" onClick={onCancel}>
            {words.cancelQueue}
          </Button>
        ) : undefined
      }
    />
  );
}
