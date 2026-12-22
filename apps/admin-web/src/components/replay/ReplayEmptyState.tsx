/**
 * 回放页的整体空状态（01-04）：没有 unit、没有对话、没有任务时整页只给这一块，写明原因和下一步——
 * - 系统提示里有链路报错（类别见 workspace/ActivityParts.noticeKindOf）：标题 = 一句人话（如「没连上语音模型：还没配置模型端点」），
 *   下面一句下一步；「去设置」直达对应设置（未配置 / 配置有误 / 中途断开 → 语音模型端点；连不上且是证书问题 → 跳过 TLS 校验开关；
 *   会话接入停用 → 会话接入的启用开关），「开始新会话」回开始页；「详情」展开服务端原文（可能带配置键 / 本机路径）；
 * - 认不出类别的提示：标题「这次会话没能正常进行」+「详情」；
 * - 什么都没有：「这次会话没有留下内容」+ 一句说明 +「开始新会话」。
 */
import { InboxOutlined, WarningOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useMessages } from '../../i18n/messages';
import { O5_SETTINGS_PATH, voiceLinkSettingsPath } from '../../store/voiceLink';
import { RawDetails, isErrorNotice, noticeKindOf, type ErrorNoticeKind } from '../workspace/ActivityParts';
import { BG_CONTAINER, BORDER_SUBTLE, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';

/** 「会话接入」插件的启用开关（interaction.enabled）：会话接入被停用时的落点。 */
const INTERACTION_ENABLED_PATH = '/settings?ns=interaction&field=enabled';

export interface ReplayFailure {
  /** 认得出的报错类别；undefined = 有提示但认不出类别。 */
  kind: ErrorNoticeKind | undefined;
  /** 服务端原文（多条按时间顺序换行拼起来）。 */
  raw: string;
}

/** 空会话的失败原因：系统提示里第一条认得出的报错定类别（根因在前），原文全给；没有提示 = undefined。授权 / 提问留痕不算。 */
export function replayFailureOf(notices: ReadonlyArray<{ text: string }>): ReplayFailure | undefined {
  const lines = notices.map((notice) => notice.text).filter((text) => noticeKindOf(text) !== 'prompt');
  if (lines.length === 0) return undefined;
  const kind = lines.map(noticeKindOf).find(isErrorNotice);
  return { kind, raw: lines.join('\n') };
}

/** 「去设置」的落点（没有对口设置项的类别不给按钮）。 */
export function failureSettingsPath(failure: ReplayFailure): string | undefined {
  switch (failure.kind) {
    case 'unconfigured':
    case 'misconfigured':
    case 'closed':
      return O5_SETTINGS_PATH;
    case 'unreachable':
      return voiceLinkSettingsPath({ state: 'failed', reason: failure.raw });
    case 'disabled':
      return INTERACTION_ENABLED_PATH;
    default:
      return undefined;
  }
}

export function ReplayEmptyState({ notices }: { notices: ReadonlyArray<{ text: string }> }) {
  const navigate = useNavigate();
  const m = useMessages();
  const words = m.replay;
  const failure = replayFailureOf(notices);
  const settingsPath = failure !== undefined ? failureSettingsPath(failure) : undefined;
  const title = failure === undefined ? words.empty.title : failure.kind !== undefined ? words.notice.kinds[failure.kind] : words.empty.otherTitle;
  const body = failure === undefined ? words.empty.body : words.empty.next[failure.kind ?? 'other'];
  return (
    <div
      className="cpm-card cpm-replay-empty"
      data-failure={failure?.kind ?? (failure !== undefined ? 'other' : 'none')}
      style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '28px 32px', display: 'flex', gap: 14, alignItems: 'flex-start', maxWidth: 720 }}
    >
      {failure !== undefined ? <WarningOutlined style={{ fontSize: 20, color: STATUS_WARNING, marginTop: 2 }} /> : <InboxOutlined style={{ fontSize: 20, color: TEXT_SECONDARY, marginTop: 2 }} />}
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 15, fontWeight: 600 }}>{title}</div>
        <div style={{ fontSize: 13, color: TEXT_SECONDARY, lineHeight: 1.6 }}>{body}</div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginTop: 4 }}>
          {settingsPath !== undefined && (
            <Button type="primary" onClick={() => navigate(settingsPath)}>
              {m.common.goSettings}
            </Button>
          )}
          {failure?.kind !== 'unavailable' && (
            <Button type={settingsPath === undefined ? 'primary' : 'default'} onClick={() => navigate('/')}>
              {words.empty.newSession}
            </Button>
          )}
        </div>
        {failure !== undefined && (
          <div>
            <RawDetails raw={failure.raw} labels={words.notice} />
          </div>
        )}
      </div>
    </div>
  );
}
