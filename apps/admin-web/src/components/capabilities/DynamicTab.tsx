/**
 * 「热注册」tab（设计 cap-design.md §2.5）：紧凑列表（名称 / 状态 / kind / 风险 / entry），待审核排最上面并带「批准装载 / 拒绝」；
 * 已批准 / 已启用的行两个开关：「前台」= 三层前台层（热注册工具缺省关）、「后台」= 三层后台层。skill 层不出现。
 */
import { CheckOutlined, StopOutlined } from '@ant-design/icons';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Empty, Popconfirm, Skeleton, Tag, Tooltip, message } from 'antd';
import { useMemo } from 'react';
import { approveDynamicTool, rejectDynamicTool } from '../../api/admin';
import type { DynamicToolView, ToolRisk } from '../../types/api';
import { useMessages } from '../../i18n/messages';
import { SectionCard } from '../SectionCard';
import { isDynamicLive, sortDynamicTools } from './capabilityModel';
import { LayerSwitch } from './RowControls';
import { ToolRow } from './ToolRow';
import { errorText, useCapabilityLocks, useDynamicToolsQuery } from './useCapabilityData';
import { useLayerControls, type LayerControls } from './useLayerControls';

const STATUS_COLOR: Record<DynamicToolView['status'], string | undefined> = { pending: 'orange', approved: 'blue', active: 'green', disabled: undefined };
/** 风险色标（低危不着色，中危橙、高危红——语义唯一）。 */
const RISK_COLOR: Record<ToolRisk, string | undefined> = { low: undefined, medium: 'orange', high: 'red' };

function ReviewButtons({ tool, onReview, pending }: { tool: DynamicToolView; onReview: (action: 'approve' | 'reject') => void; pending: boolean }) {
  const t = useMessages().capabilities.dynamic;
  return (
    <span style={{ display: 'inline-flex', gap: 6 }}>
      <Button type="primary" size="small" icon={<CheckOutlined />} loading={pending} onClick={() => onReview('approve')}>
        {t.approve}
      </Button>
      <Popconfirm title={t.rejectTitle(tool.name)} description={t.rejectDescription} okText={t.reject} okButtonProps={{ danger: true }} onConfirm={() => onReview('reject')}>
        <Button size="small" danger icon={<StopOutlined />}>
          {t.reject}
        </Button>
      </Popconfirm>
    </span>
  );
}

function LiveSwitches({ name, controls }: { name: string; controls: LayerControls }) {
  const t = useMessages().capabilities.dynamic;
  return (
    <span style={{ display: 'inline-flex', gap: 12, alignItems: 'center', fontSize: 12 }}>
      <span style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
        <LayerSwitch name={name} layer="frontend" controls={controls} />
        {t.frontend}
      </span>
      <span style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
        <LayerSwitch name={name} layer="background" controls={controls} />
        {t.background}
      </span>
    </span>
  );
}

export function DynamicTab({ onOpenTool }: { onOpenTool: (name: string) => void }) {
  const t = useMessages().capabilities;
  const queryClient = useQueryClient();
  const query = useDynamicToolsQuery();
  const locks = useCapabilityLocks();
  const tools = useMemo(() => sortDynamicTools(query.data ?? []), [query.data]);
  const liveNames = useMemo(() => tools.filter(isDynamicLive).map((tool) => tool.name), [tools]);
  const dynamicNames = useMemo(() => new Set(liveNames), [liveNames]);
  const controls = useLayerControls(liveNames, dynamicNames, locks.switches);
  const review = useMutation({
    mutationFn: ({ name, action }: { name: string; action: 'approve' | 'reject' }) => (action === 'approve' ? approveDynamicTool(name) : rejectDynamicTool(name)),
    onSuccess: (_result, { name, action }) => {
      void message.success(action === 'approve' ? t.dynamic.approved(name) : t.dynamic.rejected(name));
      void queryClient.invalidateQueries({ queryKey: ['tools'] });
    },
    onError: (error) => void message.error(t.dynamic.reviewFailed(errorText(error))),
  });

  if (query.error != null) return <Alert type="info" showIcon message={t.dynamic.loadErrorTitle} description={t.dynamic.loadErrorDescription} />;
  if (query.isLoading) return <Skeleton active paragraph={{ rows: 4 }} />;
  return (
    <SectionCard bodyStyle={{ padding: '10px 6px' }}>
      <p className="cap-pane-hint">{t.dynamic.hint}</p>
      {tools.length === 0 && <Empty description={t.dynamic.empty} />}
      {tools.map((tool) => {
        const meta = (
          <>
            <Tag color={STATUS_COLOR[tool.status]}>{t.dynamic.status[tool.status]}</Tag>
            <Tag>{tool.kind}</Tag>
            <Tag color={RISK_COLOR[tool.risk]}>{t.dynamic.risk[tool.risk]}</Tag>
            <Tooltip title={tool.entry}>
              <code className="cap-mono" style={{ maxWidth: 160, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {tool.entry}
              </code>
            </Tooltip>
          </>
        );
        const control =
          tool.status === 'pending' ? (
            <ReviewButtons tool={tool} pending={review.isPending && review.variables?.name === tool.name} onReview={(action) => review.mutate({ name: tool.name, action })} />
          ) : isDynamicLive(tool) ? (
            <LiveSwitches name={tool.name} controls={controls} />
          ) : null;
        return <ToolRow key={tool.name} name={tool.name} description={tool.description} meta={meta} control={control} onOpen={onOpenTool} />;
      })}
    </SectionCard>
  );
}
