/**
 * 自动化页「规则」页签的规则表（pages/RulesPage）：GET/PUT/DELETE /api/v1/rules + POST /rules/:id/enable。
 * - 任务模型提议、还没启用的规则（source=brain && !enabled）置顶待审，其余按优先级；
 * - 没绑定定时任务的定时规则（utils/ruleParams.isUnboundSchedule：只记了 cron 表达式的旧规则等）规则闸不会触发，
 *   旁边标「不会触发 · 请重新选择定时任务」，点开编辑抽屉；
 * - 触发类型徽标带图标 + 文字，不只靠颜色；
 * - 「规则」列第一行是人话摘要（utils/ruleSummary：触发内容 → 动作内容，超长省略、悬停看全文），规则 id 降为第二行小号灰字；
 *   人脸 / 定时规则的名字从人脸库、定时任务列表里查（表里有这类规则才拉），查不到退回原始 id。
 */
import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarOutlined, DeleteOutlined, MessageOutlined, ThunderboltOutlined, UserOutlined } from '@ant-design/icons';
import { Button, Popconfirm, Switch, Table, Tag, Tooltip, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { deleteRule, enableRule, fetchCronJobs, updateRule } from '../api/admin';
import type { Rule } from '../types/api';
import { FONT_UTILITY, TEXT_TERTIARY } from '../theme/tokens';
import { useMessages } from '../i18n/messages';
import { ruleSummary, schedulePromptPreviews, type RuleSummaryLookups } from '../utils/ruleSummary';
import { PERSONS_QUERY_KEY, fetchFacePersons } from './RulePerception';
import { ACTION_LABELS, TRIGGER_LABELS, UNBOUND_SCHEDULE_TITLE, isUnboundSchedule, unboundScheduleReason, type ActionKind, type TriggerKind } from '../utils/ruleParams';
import { QUERY_KEY_RULES } from './RuleEditorDrawer';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

/** trigger 类型徽标（图标+文字，语义全站唯一）。 */
const TRIGGER_META: Record<TriggerKind, { color: string; icon: JSX.Element }> = {
  face: { color: 'geekblue', icon: <UserOutlined /> },
  keyword: { color: 'cyan', icon: <MessageOutlined /> },
  schedule: { color: 'blue', icon: <CalendarOutlined /> },
  event: { color: 'purple', icon: <ThunderboltOutlined /> },
};

const SOURCE_TAGS: Record<Rule['source'], JSX.Element> = {
  user: <Tag>用户</Tag>,
  brain: <Tag color="purple">任务模型生成</Tag>,
};

const formatCooldown = (ms: number): string => (ms >= 60_000 ? `${Math.round(ms / 60_000)}min` : `${ms / 1000}s`);

/** 任务模型提议且未启用 = 待人审核，置顶。 */
export const isPendingReview = (rule: Rule): boolean => rule.source === 'brain' && !rule.enabled;

/** 表格顺序：待审核置顶，其余按优先级（数字小的先判）。 */
export function sortRules(rules: Rule[]): Rule[] {
  return [...rules].sort((a, b) => {
    const pending = Number(isPendingReview(b)) - Number(isPendingReview(a));
    return pending !== 0 ? pending : a.priority - b.priority;
  });
}

/** 未绑定定时规则标签的悬停说明 / 读屏全文：现在不会触发 + 原因 + 点这里重选。 */
const unboundScheduleHint = (rule: Rule): string => `${UNBOUND_SCHEDULE_TITLE}。${unboundScheduleReason(rule.trigger)}点这里选一个定时任务。`;

export function RuleTable({ rules, hitCounts, onEdit }: { rules: Rule[]; hitCounts: Map<string, number>; onEdit(rule: Rule): void }) {
  const words = useMessages().automation.ruleSummary;
  const queryClient = useQueryClient();
  // 摘要里的名字：表里有人脸 / 定时规则才去拉人脸库与定时任务（与新建抽屉同一份缓存）；拉不到就显示原始 id
  const persons = useQuery({ queryKey: PERSONS_QUERY_KEY, queryFn: fetchFacePersons, retry: false, enabled: rules.some((rule) => rule.trigger.kind === 'face') });
  const cronJobs = useQuery({ queryKey: ['cron'], queryFn: fetchCronJobs, retry: false, enabled: rules.some((rule) => rule.trigger.kind === 'schedule') });
  const lookups = useMemo<RuleSummaryLookups>(
    () => ({
      ...(persons.data !== undefined ? { persons: new Map(persons.data.map((person) => [person.personId, person.name])) } : {}),
      ...(cronJobs.data !== undefined ? { jobs: schedulePromptPreviews(cronJobs.data) } : {}),
    }),
    [persons.data, cronJobs.data],
  );
  const invalidateRules = (): void => void queryClient.invalidateQueries({ queryKey: QUERY_KEY_RULES });

  const toggleMutation = useMutation({
    mutationFn: async ({ rule, next }: { rule: Rule; next: boolean }) => {
      // 待启用候选走专用 enable 通路；其余启停走全量 PUT
      if (next && !rule.enabled) return enableRule(rule.id);
      return updateRule(rule.id, { ...rule, enabled: next });
    },
    onSuccess: (_result, { rule, next }) => {
      message.success(next ? `已启用 ${rule.id}` : `已停用 ${rule.id}`);
      invalidateRules();
    },
    onError: (error) => message.error(`启停失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const deleteMutation = useMutation({
    mutationFn: deleteRule,
    onSuccess: (result) => {
      message.success(`已删除规则 ${result.id}`);
      invalidateRules();
    },
    onError: (error) => message.error(`删除失败：${error instanceof Error ? error.message : String(error)}`),
  });

  const columns: ColumnsType<Rule> = [
    {
      title: '规则',
      dataIndex: 'id',
      render: (id: string, rule) => {
        const summary = ruleSummary(rule, words, lookups);
        return (
          <div className="cpm-rule-cell" style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Typography.Text className="cpm-rule-summary" ellipsis={{
                  tooltip: (
                    <>
                      <div>{words.tooltipTrigger(summary.trigger)}</div>
                      <div>{words.tooltipAction(summary.action)}</div>
                    </>
                  ),
                }} style={{ flex: '0 1 auto', minWidth: 0 }}>
                {summary.trigger}
                <span style={{ color: TEXT_TERTIARY, margin: '0 6px' }}>{words.arrow}</span>
                <span style={rule.action.kind === 'tool' ? mono : undefined}>{summary.action}</span>
              </Typography.Text>
              {isPendingReview(rule) && <Tag color="orange" style={{ flex: 'none', marginInlineEnd: 0 }}>待审核</Tag>}
              {isUnboundSchedule(rule.trigger) && (
                <Tooltip title={unboundScheduleHint(rule)}>
                  <Tag
                    color="warning"
                    role="button"
                    tabIndex={0}
                    aria-label={unboundScheduleHint(rule)}
                    className="cpm-rule-legacy-schedule"
                    style={{ cursor: 'pointer', flex: 'none', marginInlineEnd: 0 }}
                    onClick={() => onEdit(rule)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') onEdit(rule);
                    }}
                  >
                    不会触发 · 请重新选择定时任务
                  </Tag>
                </Tooltip>
              )}
            </div>
            <code className="cpm-rule-id" style={{ ...mono, fontSize: 11, lineHeight: '16px', color: TEXT_TERTIARY, background: 'none', padding: 0 }}>
              {id}
            </code>
          </div>
        );
      },
    },
    {
      title: '触发',
      key: 'trigger',
      width: 110,
      filters: (Object.entries(TRIGGER_LABELS) as Array<[TriggerKind, string]>).map(([value, text]) => ({ value, text })),
      onFilter: (value, rule) => rule.trigger.kind === value,
      render: (_, rule) => (
        <Tag color={TRIGGER_META[rule.trigger.kind].color} icon={TRIGGER_META[rule.trigger.kind].icon}>
          {TRIGGER_LABELS[rule.trigger.kind]}
        </Tag>
      ),
    },
    { title: '动作', key: 'action', width: 120, render: (_, rule) => <Tag>{ACTION_LABELS[rule.action.kind as ActionKind]}</Tag> },
    { title: '来源', dataIndex: 'source', width: 110, render: (source: Rule['source']) => SOURCE_TAGS[source] },
    { title: '优先级', dataIndex: 'priority', width: 80, align: 'right', sorter: (a, b) => a.priority - b.priority, render: (priority: number) => <span style={mono}>{priority}</span> },
    { title: '冷却', dataIndex: 'cooldown_ms', width: 80, align: 'right', render: (ms: number) => <span style={mono}>{formatCooldown(ms)}</span> },
    // 命中记录窗口内计数
    { title: '命中', key: 'hits', width: 70, align: 'right', render: (_, rule) => <span style={mono}>{hitCounts.get(rule.id) ?? 0}</span> },
    {
      title: '启停',
      key: 'enabled',
      width: 70,
      align: 'center',
      render: (_, rule) => (
        <Switch
          size="small"
          checked={rule.enabled}
          loading={toggleMutation.isPending && toggleMutation.variables?.rule.id === rule.id}
          aria-label={`${rule.id} 启停开关`}
          onChange={(value) => toggleMutation.mutate({ rule, next: value })}
        />
      ),
    },
    {
      title: '',
      key: 'ops',
      width: 50,
      render: (_, rule) => (
        <Popconfirm
          title={`删除规则 ${rule.id}？`}
          description="删除后立即从匹配集移除，不可恢复。"
          okText="删除"
          okButtonProps={{ danger: true }}
          onConfirm={() => deleteMutation.mutate(rule.id)}
        >
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`删除规则 ${rule.id}`} />
        </Popconfirm>
      ),
    },
  ];

  return (
    <Table<Rule>
      rowKey="id"
      size="small"
      // 固定布局：「规则」列吃掉其余列定宽后剩下的宽度，长摘要在列内省略而不是把表撑宽
      tableLayout="fixed"
      columns={columns}
      dataSource={sortRules(rules)}
      pagination={false}
      locale={{ emptyText: '还没有规则——点右上「新建规则」造一条，或让任务模型在任务里沉淀' }}
    />
  );
}
