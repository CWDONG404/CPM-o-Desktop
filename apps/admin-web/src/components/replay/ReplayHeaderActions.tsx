/**
 * 回放页头部右侧的操作区（pages/SessionReplayPage.tsx）：外面只留「导出」与「⋯」更多；
 * 保留 / 归档（已归档时为「取消归档」）/ 推送到外部库（只在装了推送目标且它说现在能推时才出，见 ext/session-push）/ 删除会话都在「⋯」里（replayMenuItems）。
 * - 保留、归档两项各带一句说明（保留 = 不会被自动清理；归档 = 只从列表收起、随时可恢复、不影响自动清理）；
 *   已保留 / 已归档的状态由标题旁的小标签表达（页面负责），菜单项随状态换成「取消保留」「取消归档」；
 * - 归档：PUT /sessions/:id/archive；会话进行中（本页判为 live）时禁用并说明原因（服务端对进行中的会话回 409）；
 * - 删除：危险色；先确认（会话记录、录音与这次会话的后台任务都删，记忆与收藏的画布保留，不可恢复）→ DELETE /sessions/:id，
 *   成功后刷新会话列表并回开始页；服务端拒绝（进行中 / 后台任务没结束，409）时原样报服务端的原因；会话进行中时禁用。
 * 写操作成功后一律 invalidate ['sessions'] 前缀（侧栏各口径的列表一起刷新）与本会话详情 ['session', id]。
 * 类名 / 属性：更多按钮 .cpm-replay-more（aria-label=actions.more；data-menu-keys / data-menu-disabled 列出菜单里有哪些项、哪些不可用），
 * 菜单项 key = pin / archive / push / delete。
 */
import type { ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { DeleteOutlined, DownloadOutlined, FlagFilled, FlagOutlined, InboxOutlined, MessageOutlined, MoreOutlined, ShareAltOutlined } from '@ant-design/icons';
import { Button, Dropdown, Modal, message, type MenuProps } from 'antd';
import { useNavigate } from 'react-router-dom';
import { deleteSession, sessionExportUrl, setSessionArchived, setSessionPinned, type SessionListItem } from '../../api/sessions';
import { pushSession, useSessionPushAvailable, useSessionPushWords } from '../../ext/session-push';
import type { Messages } from '../../i18n/messages';
import { useEarlierTasks } from '../../store/earlierTasks';
import { TEXT_SECONDARY } from '../../theme/tokens';

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export type ReplayMenuKey = 'pin' | 'archive' | 'push' | 'delete';

export interface ReplayMenuState {
  pinned: boolean;
  archived: boolean;
  /** 会话进行中：归档与删除不可用。 */
  live: boolean;
  /** 现在能不能推到外部库（没有推送目标时恒 false，菜单里不出这一项）。 */
  pushEnabled: boolean;
  /** 推送项的标题（由目标自带；pushEnabled 为真时必给）。 */
  pushLabel?: string;
  /** 正在提交的项（提交中不可再点）。 */
  pending?: Partial<Record<ReplayMenuKey, boolean>>;
}

/** 菜单项正文：动作名 + 一句说明（小字，可换行）。 */
function ItemLabel({ title, desc }: { title: string; desc?: string }): ReactNode {
  return (
    <span style={{ display: 'flex', flexDirection: 'column', lineHeight: 1.45, padding: '2px 0', maxWidth: 280, whiteSpace: 'normal' }}>
      <span>{title}</span>
      {desc !== undefined && <span style={{ fontSize: 11.5, color: TEXT_SECONDARY }}>{desc}</span>}
    </span>
  );
}

type MenuItems = NonNullable<MenuProps['items']>;

/** 「⋯」菜单项（纯函数：页面与单测共用同一份）。 */
export function replayMenuItems(state: ReplayMenuState, actions: Messages['replay']['actions']): MenuItems {
  const pending = state.pending ?? {};
  const items: MenuItems = [
    {
      key: 'pin',
      icon: state.pinned ? <FlagFilled /> : <FlagOutlined />,
      label: <ItemLabel title={state.pinned ? actions.unpin : actions.pin} desc={state.pinned ? actions.unpinDesc : actions.pinDesc} />,
      disabled: pending.pin === true,
    },
    {
      key: 'archive',
      icon: <InboxOutlined />,
      label: <ItemLabel title={state.archived ? actions.unarchive : actions.archive} desc={state.live ? actions.busyHint : state.archived ? actions.unarchiveDesc : actions.archiveDesc} />,
      disabled: state.live || pending.archive === true,
    },
  ];
  if (state.pushEnabled && state.pushLabel !== undefined) items.push({ key: 'push', icon: <ShareAltOutlined />, label: <ItemLabel title={state.pushLabel} />, disabled: pending.push === true });
  items.push(
    { type: 'divider' },
    {
      key: 'delete',
      danger: true,
      icon: <DeleteOutlined />,
      label: <ItemLabel title={actions.delete} {...(state.live ? { desc: actions.busyHint } : {})} />,
      disabled: state.live || pending.delete === true,
    },
  );
  return items;
}

/** 菜单里的项（不含分隔线）与其中不可用的项：挂在更多按钮的 data-* 上，静态渲染也看得见菜单结构。 */
function menuKeys(items: MenuItems): { keys: string; disabled: string } {
  const real = items.filter((item): item is NonNullable<MenuItems[number]> & { key: string; disabled?: boolean } => item !== null && 'key' in item && typeof item.key === 'string');
  return { keys: real.map((item) => item.key).join(' '), disabled: real.filter((item) => item.disabled === true).map((item) => item.key).join(' ') };
}

export interface ReplayHeaderActionsProps {
  sessionId: string;
  session: Pick<SessionListItem, 'pinned' | 'archived'>;
  /** 会话进行中（本窗口连着 / 别处还在活动）：归档与删除都不可用。 */
  live: boolean;
  words: Messages['replay'];
  onContinue(): void;
}

export function ReplayHeaderActions({ sessionId, session, live, words, onContinue }: ReplayHeaderActionsProps) {
  const queryClient = useQueryClient();
  // 推送到外部库：有目标且目标说现在能推才出这一项（没有目标 = 公开发行的缺省形态 → 整项不出）
  const pushEnabled = useSessionPushAvailable();
  const pushWords = useSessionPushWords();
  const navigate = useNavigate();
  const [modal, modalHolder] = Modal.useModal();
  const actions = words.actions;

  const refresh = (): void => {
    void queryClient.invalidateQueries({ queryKey: ['session', sessionId] });
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
  };
  const pinMutation = useMutation({
    mutationFn: (pinned: boolean) => setSessionPinned(sessionId, pinned),
    onSuccess: (result) => {
      void message.success(result.pinned ? actions.pinnedToast : actions.unpinnedToast);
      refresh();
    },
  });
  const archiveMutation = useMutation({
    mutationFn: (archived: boolean) => setSessionArchived(sessionId, archived),
    onSuccess: (result) => {
      void message.success(result.archived ? actions.archivedToast : actions.unarchivedToast);
      refresh();
    },
    onError: (error, archived) => void message.error((archived ? actions.archiveFailed : actions.unarchiveFailed)(errorText(error))),
  });
  const deleteMutation = useMutation({
    mutationFn: () => deleteSession(sessionId),
    onSuccess: () => {
      void message.success(actions.deletedToast);
      // 只刷新列表：本会话详情不 invalidate（页面还挂着，重取只会 404 闪一下错误页），随即回开始页
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      // 任务页翻库加载过的本会话任务（库里已随会话删掉）一并忘掉
      useEarlierTasks.getState().forgetSessions([sessionId]);
      navigate('/');
    },
    onError: (error) => void message.error(actions.deleteFailed(errorText(error))),
  });
  const pushMutation = useMutation({
    mutationFn: () => pushSession(sessionId),
    onSuccess: (result) => void message.success(result.status === 'done' ? (pushWords?.done(result.url ?? '') ?? '') : (pushWords?.pending(result.detail ?? '') ?? '')),
    onError: (error) => void message.error(pushWords?.failed(errorText(error)) ?? errorText(error)),
  });

  const confirmDelete = (): void => {
    void modal.confirm({
      title: actions.deleteConfirmTitle,
      content: actions.deleteConfirmBody,
      okText: actions.deleteOk,
      okButtonProps: { danger: true },
      autoFocusButton: 'cancel',
      // 返回 Promise：确认按钮转圈到请求结束；失败由 onError 报，弹窗照样关
      onOk: () => deleteMutation.mutateAsync().catch(() => undefined),
    });
  };

  const items = replayMenuItems(
    {
      pinned: session.pinned,
      archived: session.archived === true,
      live,
      pushEnabled,
      ...(pushWords !== undefined ? { pushLabel: pushWords.action } : {}),
      pending: { pin: pinMutation.isPending, archive: archiveMutation.isPending, push: pushMutation.isPending, delete: deleteMutation.isPending },
    },
    actions,
  );
  const shape = menuKeys(items);
  const onMenu = (key: string): void => {
    if (key === 'pin') pinMutation.mutate(!session.pinned);
    else if (key === 'archive') archiveMutation.mutate(session.archived !== true);
    else if (key === 'push') pushMutation.mutate();
    else if (key === 'delete') confirmDelete();
  };
  const busy = pinMutation.isPending || archiveMutation.isPending || pushMutation.isPending;

  return (
    <>
      {modalHolder}
      <Button icon={<MessageOutlined />} disabled={live} onClick={onContinue}>
        {words.actions.continueSession}
      </Button>
      <Button icon={<DownloadOutlined />} href={sessionExportUrl(sessionId)}>
        {actions.export}
      </Button>
      <Dropdown trigger={['click']} placement="bottomRight" menu={{ items, onClick: ({ key }) => onMenu(key) }}>
        <Button className="cpm-replay-more" icon={<MoreOutlined />} loading={busy} aria-label={actions.more} data-menu-keys={shape.keys} data-menu-disabled={shape.disabled} />
      </Dropdown>
    </>
  );
}
