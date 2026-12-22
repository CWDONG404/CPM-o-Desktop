/**
 * 委派中间消息面板（v2 观察通道 + mailbox 追加指令）：
 * - GET /delegations/:id/messages?after= 增量轮询（seq 游标；进行中任务 3s 一拍，
 *   终态任务只拉一次——消息不再增长）；合并逻辑在纯函数层 delegationMessages.ts。
 * - active 时出小输入框 → POST /delegations/:id/send（下一轮后台推理前以
 *   「【追加指令】…」注入 ReAct 线程）；已终态/不存在 404 → 文案提示不报错栈。
 * - 任务不在任务模型台账（服务重启前的旧任务）→ GET 404，给一句说明并停止轮询。
 * 三处共用：工作台委派气泡展开区 / 任务中心委派表展开行 / 会话 Dock 委派条目。
 */
import { useEffect, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { SendOutlined } from '@ant-design/icons';
import { Button, Input, Space, Typography, message } from 'antd';
import type { BrainTaskMessage } from '@cpmo/protocol';
import { fetchDelegationMessages, sendDelegationMessage } from '../../api/admin';
import { useMessages } from '../../i18n/messages';
import { mergeDelegationMessages } from './delegationMessages';
import { TaskEventBody, TaskEventKindPill } from './TaskEventView';
import { BORDER_SUBTLE, FONT_UTILITY, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

/** 进行中任务的增量轮询间隔。 */
const MESSAGES_POLL_MS = 3_000;

export function DelegationMessagesPanel({
  delegationId,
  active,
  compact = false,
}: {
  delegationId: string;
  /** 任务仍在跑（queued/running）——true 时持续轮询并展示发送框。 */
  active: boolean;
  /** Dock 口袋视图密度（更小字号与高度）。 */
  compact?: boolean;
}) {
  const words = useMessages().activity;
  const [items, setItems] = useState<BrainTaskMessage[]>([]);
  const [unavailable, setUnavailable] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState('');
  const nextRef = useRef(0);
  const deadRef = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let stopped = false;
    deadRef.current = false;
    nextRef.current = 0;
    setItems([]);
    setUnavailable(false);
    setLoaded(false);
    const pull = async (): Promise<void> => {
      if (deadRef.current) return;
      try {
        const page = await fetchDelegationMessages(delegationId, nextRef.current);
        if (stopped) return;
        nextRef.current = page.next;
        setLoaded(true);
        if (page.messages.length > 0) setItems((prev) => mergeDelegationMessages(prev, page.messages));
      } catch {
        if (stopped) return;
        // 404 = 任务不在任务模型台账（服务重启后旧台账已清）——给一句说明并停轮询
        deadRef.current = true;
        setUnavailable(true);
        setLoaded(true);
      }
    };
    void pull();
    if (!active) return () => void (stopped = true);
    const timer = window.setInterval(() => void pull(), MESSAGES_POLL_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [delegationId, active]);

  // 新消息到达自动贴底（观察流语义：最新的最重要）
  useEffect(() => {
    const el = listRef.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [items.length]);

  const sendMutation = useMutation({
    mutationFn: (text: string) => sendDelegationMessage(delegationId, text),
    onSuccess: () => {
      message.success('已送入 mailbox——下一轮后台推理前以「【追加指令】」注入');
      setDraft('');
    },
    onError: (error) => {
      const text = error instanceof Error ? error.message : String(error);
      message.warning(
        text.includes('not running') || text.includes('无处生效')
          ? '任务已结束或不在任务模型台账，追加指令无处生效'
          : `发送失败：${text}`,
      );
    },
  });
  const trySend = (): void => {
    const text = draft.trim();
    if (text !== '' && !sendMutation.isPending) sendMutation.mutate(text);
  };

  const fontSize = compact ? 11 : 12;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {unavailable ? (
        <Typography.Text type="secondary" style={{ fontSize }}>
          该任务没有中间消息通道——任务不在任务模型台账里（多半是服务重启前的旧任务）。
        </Typography.Text>
      ) : items.length === 0 ? (
        <Typography.Text type="secondary" style={{ fontSize }}>
          {loaded ? '还没有中间消息——后台每轮的前导说明与工具结果摘要会流到这里' : '加载中…'}
        </Typography.Text>
      ) : (
        <div
          ref={listRef}
          role="log"
          aria-label={`后台任务 ${delegationId} 中间消息流`}
          style={{
            maxHeight: compact ? 140 : 220,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            background: SURFACE_SUBTLE,
            border: `1px solid ${BORDER_SUBTLE}`,
            borderRadius: 6,
            padding: '6px 8px',
          }}
        >
          {items.map((item) => (
            <div key={item.seq} style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
              <span style={{ marginTop: 1, display: 'inline-flex' }}>
                <TaskEventKindPill kind={item.kind} size={10} />
              </span>
              {/* 与活动流 / 任务页同一渲染件：思考折叠、工具原样、自带卡片随行 */}
              <div style={{ flex: 1, minWidth: 0 }}>
                <TaskEventBody event={item} fontSize={fontSize} lines={compact ? 3 : 4} chars={compact ? 160 : 240} fadeTo={SURFACE_SUBTLE} />
              </div>
              <span style={{ fontSize: 10, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY, flex: 'none' }} title={words.iteration(item.iteration, item.seq)}>
                {new Date(item.ts).toLocaleTimeString()}
              </span>
            </div>
          ))}
        </div>
      )}
      {active && !unavailable && (
        <Space.Compact style={{ width: '100%' }}>
          <Input
            size="small"
            placeholder="给后台任务追加一句指令（回车发送）"
            value={draft}
            maxLength={2000}
            style={{ fontSize }}
            aria-label={`给后台任务 ${delegationId} 追加指令`}
            onChange={(event) => setDraft(event.target.value)}
            onPressEnter={trySend}
          />
          <Button
            size="small"
            type="primary"
            icon={<SendOutlined />}
            disabled={draft.trim() === ''}
            loading={sendMutation.isPending}
            aria-label="发送追加指令"
            onClick={trySend}
          >
            发送
          </Button>
        </Space.Compact>
      )}
    </div>
  );
}
