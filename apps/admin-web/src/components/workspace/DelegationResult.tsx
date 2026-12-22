/**
 * 后台任务结论（按需取全文）：delegation.update 只带 120 字摘要；点「查看结论」时才
 * GET /tasks/:id 拉全量 result，按 Markdown 渲染（任务模型的结论常是标题/表格/粗体）。
 * 已不在台账里的任务（服务重启前的旧任务等）404 → 退回显示摘要。
 * 对话页活动流「↩ 后台已返回」标记与右栏任务卡共用。
 */
import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { DownOutlined, UpOutlined } from '@ant-design/icons';
import { Typography } from 'antd';
import { apiGet } from '../../api/http';
import { useMessages } from '../../i18n/messages';
import type { TaskSummary } from '../../types/api';
import { MarkdownText } from '../MarkdownText';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';

export function DelegationResult({
  delegationId,
  summary,
  status,
  fontSize = 12.5,
  defaultOpen = false,
  label,
}: {
  delegationId: string;
  /** delegation.update 里的摘要（服务端截断 120 字），未展开/取不到全文时显示。 */
  summary: string;
  status: 'done' | 'failed' | 'cancelled';
  fontSize?: number;
  defaultOpen?: boolean;
  /** 折叠钮文案；缺省按状态（查看结论 / 查看失败原因）。 */
  label?: string;
}): ReactNode {
  const words = useMessages().activity.result;
  const [open, setOpen] = useState(defaultOpen);
  const task = useQuery({
    queryKey: ['task', delegationId],
    queryFn: () => apiGet<TaskSummary>(`/tasks/${encodeURIComponent(delegationId)}`),
    enabled: open,
    retry: false,
    staleTime: 60_000,
  });

  const full = status === 'done' ? task.data?.result : task.data?.error;
  const text = full !== undefined && full !== '' ? full : summary;
  const truncatedHint = full === undefined && summary.length >= 120;
  const toggleLabel = label ?? (status === 'done' ? words.viewDone : status === 'failed' ? words.viewFailed : words.viewCancelled);

  if (summary === '' && !open) return null;

  return (
    <div style={{ marginTop: 4 }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        // font 简写放在 fontSize 之前：放后面会把字号重置成继承值（按钮比正文还大一号）
        style={{ font: 'inherit', border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: ACCENT, fontSize: Math.max(fontSize - 0.5, 11), display: 'inline-flex', alignItems: 'center', gap: 4 }}
      >
        {open ? <UpOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
        {open ? words.collapse : toggleLabel}
        {!open && task.data?.result !== undefined && task.data.result !== '' && (
          <span style={{ color: TEXT_SECONDARY }}>{words.chars(task.data.result.length >= 1_000 ? `${(task.data.result.length / 1_000).toFixed(1)}k` : String(task.data.result.length))}</span>
        )}
      </button>
      {open && (
        <div style={{ marginTop: 6, padding: '8px 12px', background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 8, fontSize, lineHeight: 1.6, color: status === 'failed' ? STATUS_CRITICAL : undefined }}>
          {task.isLoading ? (
            <Typography.Text type="secondary" style={{ fontSize: Math.max(fontSize - 1, 11) }}>
              {words.loading}
            </Typography.Text>
          ) : (
            <>
              <MarkdownText text={text} />
              {truncatedHint && (
                <Typography.Text type="secondary" style={{ display: 'block', marginTop: 6, fontSize: Math.max(fontSize - 1.5, 11) }}>
                  {words.summaryOnly}
                </Typography.Text>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
