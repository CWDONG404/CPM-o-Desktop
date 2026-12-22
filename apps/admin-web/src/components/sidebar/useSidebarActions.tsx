/**
 * 侧栏会话列表的写操作：会话行动作（打开 / 移动到分组 / 保留 / 归档 / 复制 ID / 删除）、分组的新建 / 重命名 / 删除、
 * 「在此分组新建会话」。确认框走 Modal.useModal（吃得到 ConfigProvider 的语言与主题），新建 / 重命名走 GroupNameModal；
 * 二者的挂载点（holder）由使用方渲染一次。成功后一律 invalidate ['sessions'] 前缀与 ['session-groups']。
 * 服务端 409（会话进行中 / 后台任务未结束）的 msg 是中文人话，直接 message.error 展示；分组重名 409 换成本地文案显示在弹窗里。
 */
import { useState, type ReactNode } from 'react';
import { Modal, message } from 'antd';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocation, useNavigate } from 'react-router-dom';
import type { SessionGroupItem, SessionListItem } from '@cpmo/protocol';
import {
  DEFAULT_SESSION_GROUP_ID,
  createSessionGroup,
  deleteSession,
  deleteSessionGroup,
  renameSessionGroup,
  setSessionArchived,
  setSessionGroup,
  setSessionPinned,
} from '../../api/sessions';
import { ApiError } from '../../api/http';
import { useSessionGroups } from '../../hooks/useSessions';
import { useMessages } from '../../i18n/messages';
import { useEarlierTasks } from '../../store/earlierTasks';
import { useNewSessionGroup } from '../../store/newSessionGroup';
import { useUiLayout } from '../../store/uiLayout';
import { GroupNameModal } from './GroupNameModal';
import { MOVE_TO_NEW_GROUP, moveTargetGroupId } from './sidebarGroups';

type Dialog = { mode: 'create'; moveSessionId?: string } | { mode: 'rename'; group: SessionGroupItem } | null;

export interface SidebarActions {
  /** 确认框与分组名弹窗的挂载点：使用方渲染一次。 */
  holder: ReactNode;
  /** 用户分组（服务端已按 sortOrder 排好；不含默认分组）。 */
  groups: SessionGroupItem[];
  runRowAction: (item: SessionListItem, key: string) => void;
  newSessionInGroup: (groupId: string) => void;
  openCreateGroup: () => void;
  openRenameGroup: (group: SessionGroupItem) => void;
  confirmDeleteGroup: (group: SessionGroupItem, count: number) => void;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** onNavigate：跳转（打开会话 / 新建会话）后的回调——收起态弹层据此关掉自己。 */
export function useSidebarActions(onNavigate?: () => void): SidebarActions {
  const m = useMessages();
  const words = m.shell.sidebar;
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [modal, contextHolder] = Modal.useModal();
  const groups = useSessionGroups().data ?? [];
  const [dialog, setDialog] = useState<Dialog>(null);
  const [dialogError, setDialogError] = useState<string | undefined>(undefined);

  const refresh = (sessionId?: string): void => {
    void queryClient.invalidateQueries({ queryKey: ['sessions'] });
    void queryClient.invalidateQueries({ queryKey: ['session-groups'] });
    if (sessionId !== undefined) void queryClient.invalidateQueries({ queryKey: ['session', sessionId] });
  };
  const fail = (error: unknown): void => void message.error(words.menu.pinFailed(reasonOf(error)));
  const go = (path: string): void => {
    void navigate(path);
    onNavigate?.();
  };

  // 保留 / 取消保留：同回放页 pinMutation 的接口与提示
  const pin = useMutation({
    mutationFn: ({ sessionId, pinned }: { sessionId: string; pinned: boolean }) => setSessionPinned(sessionId, pinned),
    onSuccess: (result, variables) => {
      void message.success(result.pinned ? m.replay.actions.pinnedToast : m.replay.actions.unpinnedToast);
      refresh(variables.sessionId);
    },
    onError: fail,
  });
  // 归档 / 取消归档：归档的正是当前打开的回放页时留在原页
  const archive = useMutation({
    mutationFn: ({ sessionId, archived }: { sessionId: string; archived: boolean }) => setSessionArchived(sessionId, archived),
    onSuccess: (result, variables) => {
      void message.success(result.archived ? words.archive.archived : words.archive.unarchived);
      refresh(variables.sessionId);
    },
    onError: fail,
  });
  const move = useMutation({
    mutationFn: ({ sessionId, groupId }: { sessionId: string; groupId: string; groupName: string }) => setSessionGroup(sessionId, groupId),
    onSuccess: (_result, variables) => {
      void message.success(words.menu.moved(variables.groupName));
      refresh(variables.sessionId);
    },
    onError: fail,
  });
  // 删除：删的正是当前打开的回放页 → 回开始页
  const remove = useMutation({
    mutationFn: (sessionId: string) => deleteSession(sessionId),
    onSuccess: (_result, sessionId) => {
      void message.success(words.menu.deleted);
      if (location.pathname === `/sessions/${sessionId}`) void navigate('/');
      queryClient.removeQueries({ queryKey: ['session', sessionId] });
      // 任务页翻库加载过的这次会话的任务（库里已随会话删掉）一并忘掉
      useEarlierTasks.getState().forgetSessions([sessionId]);
      refresh();
    },
    onError: fail,
  });

  const dialogFailed = (error: unknown): void =>
    setDialogError(error instanceof ApiError && error.status === 409 ? words.groups.duplicate : words.groups.failed(reasonOf(error)));
  const create = useMutation({
    mutationFn: ({ name }: { name: string; moveSessionId?: string }) => createSessionGroup(name),
    onSuccess: (group, variables) => {
      void message.success(words.groups.created(group.name));
      setDialog(null);
      refresh();
      if (variables.moveSessionId !== undefined) move.mutate({ sessionId: variables.moveSessionId, groupId: group.id, groupName: group.name });
    },
    onError: dialogFailed,
  });
  const rename = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => renameSessionGroup(id, name),
    onSuccess: () => {
      void message.success(words.groups.renamed);
      setDialog(null);
      refresh();
    },
    onError: dialogFailed,
  });

  const copyText = (text: string, copied: string): void => {
    // 非安全上下文里 navigator.clipboard 不存在：放进 then 里让同步抛错也走 catch
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(text))
      .then(() => message.success(copied))
      .catch(() => message.warning(words.menu.copyFailed));
  };
  const copySessionId = (sessionId: string): void => copyText(sessionId, words.menu.sessionIdCopied);

  const confirmDelete = (sessionId: string): void => {
    void modal.confirm({
      title: words.menu.deleteTitle,
      content: (
        <div style={{ lineHeight: 1.6 }}>
          <div>{words.menu.deleteContent}</div>
          <div style={{ marginTop: 6, fontSize: 12, opacity: 0.75 }}>{words.menu.deleteHint}</div>
        </div>
      ),
      okText: words.menu.deleteOk,
      okButtonProps: { danger: true },
      autoFocusButton: 'cancel',
      // 失败时 onError 已提示；这里吞掉拒绝，让确认框照常关掉
      onOk: () => remove.mutateAsync(sessionId).catch(() => undefined),
    });
  };

  const runRowAction = (item: SessionListItem, key: string): void => {
    const sessionId = item.sessionId;
    if (key === 'open') go(`/sessions/${sessionId}`);
    else if (key === 'pin' || key === 'unpin') pin.mutate({ sessionId, pinned: key === 'pin' });
    else if (key === 'archive' || key === 'unarchive') archive.mutate({ sessionId, archived: key === 'archive' });
    else if (key === 'copyId') copySessionId(sessionId);
    else if (key === 'copyTraceId' && item.traceId !== undefined && item.traceId !== '') copyText(item.traceId, words.menu.traceIdCopied);
    else if (key === 'delete') confirmDelete(sessionId);
    else if (key === MOVE_TO_NEW_GROUP) {
      setDialogError(undefined);
      setDialog({ mode: 'create', moveSessionId: sessionId });
    } else {
      const groupId = moveTargetGroupId(key);
      if (groupId === null || groupId === item.groupId) return;
      const groupName = groupId === DEFAULT_SESSION_GROUP_ID ? words.groups.defaultName : (groups.find((group) => group.id === groupId)?.name ?? groupId);
      move.mutate({ sessionId, groupId, groupName });
    }
  };

  const confirmDeleteGroup = (group: SessionGroupItem, count: number): void => {
    void modal.confirm({
      title: words.groups.deleteTitle(group.name),
      content: words.groups.deleteContent(count),
      okText: words.groups.deleteOk,
      okButtonProps: { danger: true },
      autoFocusButton: 'cancel',
      onOk: () =>
        deleteSessionGroup(group.id)
          .then((result) => {
            void message.success(words.groups.deleted(result.movedSessions));
            // 开始页若正选着这个分组，回默认分组；折叠记录一并清掉
            useNewSessionGroup.getState().reset(group.id);
            const layout = useUiLayout.getState();
            layout.set('sidebarCollapsedGroups', layout.sidebarCollapsedGroups.filter((id) => id !== group.id));
            refresh();
          })
          .catch(fail),
    });
  };

  const submitDialog = (name: string): void => {
    if (dialog === null) return;
    if (dialog.mode === 'create') create.mutate({ name, moveSessionId: dialog.moveSessionId });
    else rename.mutate({ id: dialog.group.id, name });
  };

  const holder = (
    <>
      {contextHolder}
      <GroupNameModal
        open={dialog !== null}
        mode={dialog?.mode ?? 'create'}
        initialName={dialog?.mode === 'rename' ? dialog.group.name : ''}
        pending={create.isPending || rename.isPending}
        error={dialogError}
        onEdit={() => setDialogError(undefined)}
        onSubmit={submitDialog}
        onCancel={() => setDialog(null)}
      />
    </>
  );

  return {
    holder,
    groups,
    runRowAction,
    newSessionInGroup: (groupId) => {
      useNewSessionGroup.getState().setGroupId(groupId);
      go('/');
    },
    openCreateGroup: () => {
      setDialogError(undefined);
      setDialog({ mode: 'create' });
    },
    openRenameGroup: (group) => {
      setDialogError(undefined);
      setDialog({ mode: 'rename', group });
    },
    confirmDeleteGroup,
  };
}
