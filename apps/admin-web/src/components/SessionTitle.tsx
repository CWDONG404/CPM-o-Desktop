/**
 * 可编辑会话标题（对话头部 / 回放页头部共用）：点铅笔或双击进入编辑，回车保存（PUT /sessions/:id/title），
 * Esc 取消；保存后让 sessions 缓存失效（侧栏同步）。sessionId 未知（会话尚未建立）时只读。
 */
import { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { EditOutlined } from '@ant-design/icons';
import { Button, Input, Tooltip, Typography, message } from 'antd';
import { setSessionTitle } from '../api/sessions';

export function SessionTitle({ sessionId, title, size = 15, onSaved }: { sessionId: string | undefined; title: string; size?: number; onSaved?(title: string): void }) {
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  useEffect(() => setDraft(title), [title]);
  const mutation = useMutation({
    mutationFn: (next: string) => setSessionTitle(sessionId as string, next),
    onSuccess: (result) => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['session', result.sessionId] });
      onSaved?.(result.title);
      setEditing(false);
    },
    onError: (error) => void message.error(`改名失败：${error instanceof Error ? error.message : String(error)}`),
  });
  const save = (): void => {
    const next = draft.trim();
    if (next === '' || next === title) {
      setEditing(false);
      setDraft(title);
      return;
    }
    mutation.mutate(next);
  };
  if (editing) {
    return (
      <Input
        autoFocus
        size="small"
        value={draft}
        maxLength={80}
        style={{ width: Math.min(420, Math.max(160, draft.length * size * 0.9)), fontSize: size, fontWeight: 600 }}
        onChange={(event) => setDraft(event.target.value)}
        onPressEnter={save}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setDraft(title);
            setEditing(false);
          }
        }}
      />
    );
  }
  return (
    <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, maxWidth: '100%', overflow: 'hidden' }}>
      <Typography.Text
        strong
        ellipsis
        style={{ display: 'block', minWidth: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: size, cursor: sessionId !== undefined ? 'text' : undefined }}
        onDoubleClick={() => sessionId !== undefined && setEditing(true)}
        title={title}
      >
        {title}
      </Typography.Text>
      {sessionId !== undefined && (
        <Tooltip title="改标题">
          <Button type="text" size="small" icon={<EditOutlined />} aria-label="改会话标题" onClick={() => setEditing(true)} style={{ opacity: 0.6, flex: 'none' }} />
        </Tooltip>
      )}
    </span>
  );
}
