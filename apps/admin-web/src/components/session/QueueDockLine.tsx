/**
 * 会话舱里的「网关排队」一行（SessionDock：标题行之下）：WS 已连上、语音模型侧还在网关排队（backendPhase=queued）时，
 * 一行排队进度「排队中（第 N 位，共 M 人，预计约 X 分钟）」（悬停多看排队编号）+「取消排队」——与对话页状态条同一个动作
 * （结束这次会话，网关随连接断开取消排队）；会话切换中排的队 / 有后台任务在跑时不给取消，结束会话走下面的断开按钮。
 * 不在排队时整行不渲染，舱高度不变。文案走 i18n（shell.voiceLink / shell.linkStatus）。
 */
import { Button } from 'antd';
import { useMessages, type Messages } from '../../i18n/messages';
import { useQueueCancel, voiceLinkLabel, type VoiceLinkInfo } from '../../hooks/useVoiceLink';
import { TEXT_SECONDARY } from '../../theme/tokens';

export function QueueDockLine({ link }: { link: VoiceLinkInfo }) {
  const words = useMessages().shell.linkStatus;
  const queueCancel = useQueueCancel(link);
  return <QueueDockLineView link={link} words={words} {...(queueCancel.cancelable ? { onCancel: queueCancel.cancel } : {})} />;
}

/** 纯视图（无 hook——单测直接调它拿元素树）：不在排队 → null；onCancel 不给 = 不出「取消排队」。 */
export function QueueDockLineView({ link, words, onCancel }: { link: VoiceLinkInfo; words: Messages['shell']['linkStatus']; onCancel?: () => void }) {
  if (link.state !== 'connecting' || link.phase !== 'queued') return null;
  const label = voiceLinkLabel(link);
  const title = link.queueTicketId !== undefined ? `${label} · ${words.queueTicket(link.queueTicketId)}` : label;
  return (
    // 字号同舱里的记忆延续行（11px）：默认舱宽下中文整句放得下，更长的省略、悬停看全文
    <div role="status" aria-live="polite" style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: TEXT_SECONDARY, minWidth: 0 }}>
      <span title={title} style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </span>
      {onCancel !== undefined && (
        <Button type="link" size="small" onClick={onCancel} style={{ padding: 0, height: 'auto', fontSize: 11, flex: 'none' }}>
          {words.cancelQueue}
        </Button>
      )}
    </div>
  );
}
