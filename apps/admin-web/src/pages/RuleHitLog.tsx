/**
 * 自动化页「命中记录」页签（pages/RulesPage）：规则被触发后做了什么、成没成。
 * 数据走 GET /api/v1/metrics/events?kind=reflex_action_ms（rule-gate.fireReflex 落 metrics，payload {action, status, matched}，
 * value=耗时）；同一份数据也给规则表算「命中」列（useRuleHits）。
 */
import { useQuery } from '@tanstack/react-query';
import { Alert, Table } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { fetchMetricsEvents } from '../api/admin';
import type { MetricEvent } from '../types/api';
import { ToolCallBadge, type ToolCallStatus } from '../components/ToolCallBadge';
import { SectionCard } from '../components/SectionCard';
import { FONT_UTILITY } from '../theme/tokens';
import { ACTION_LABELS, type ActionKind } from '../utils/ruleParams';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;
export const HIT_LOG_LIMIT = 50;
const HIT_LOG_REFRESH_MS = 10_000;

export interface RuleHitRow {
  key: string;
  ruleId: string;
  hitAt: number;
  matched: string;
  action: string;
  status: string;
  durationMs: number;
}

/** metrics 事件 → 命中行（payload 形状由 rule-gate.fireReflex 落库约定）。 */
export function toRuleHitRow(event: MetricEvent, index: number): RuleHitRow {
  const payload = (event.payload ?? {}) as { action?: unknown; status?: unknown; matched?: unknown };
  return {
    key: String(event.id ?? `${event.ts}_${index}`),
    ruleId: event.refId ?? '—',
    hitAt: event.ts,
    matched: typeof payload.matched === 'string' ? payload.matched : '—',
    action: typeof payload.action === 'string' ? payload.action : '—',
    status: typeof payload.status === 'string' ? payload.status : 'ok',
    durationMs: event.value ?? 0,
  };
}

/** 动作三态 → 全站工具调用徽标语义（ok=成功、timeout=被打断（超时中止）、其余=失败）。 */
const hitBadgeStatus = (status: string): ToolCallStatus => (status === 'ok' ? 'success' : status === 'timeout' ? 'aborted' : 'failed');

const formatHitMs = (ms: number): string => (ms >= 10_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`);

const hitColumns: ColumnsType<RuleHitRow> = [
  { title: '时间', dataIndex: 'hitAt', width: 110, render: (ts: number) => <span style={mono}>{new Date(ts).toLocaleTimeString()}</span> },
  { title: '规则', dataIndex: 'ruleId', width: 170, render: (ruleId: string) => <code style={mono}>{ruleId}</code> },
  { title: '触发现场', dataIndex: 'matched', ellipsis: true },
  {
    title: '动作结果',
    key: 'outcome',
    width: 220,
    render: (_, hit) => (
      <ToolCallBadge
        status={hitBadgeStatus(hit.status)}
        label={`${ACTION_LABELS[hit.action as ActionKind] ?? hit.action}${hit.status === 'timeout' ? ' · 超时' : ''} · ${formatHitMs(hit.durationMs)}`}
      />
    ),
  },
];

/** 命中记录查询（页面级：规则表的「命中」列与命中记录页签共用一份）。 */
export function useRuleHits() {
  const query = useQuery({
    queryKey: ['rule-hits'],
    queryFn: () => fetchMetricsEvents('reflex_action_ms', HIT_LOG_LIMIT),
    retry: false,
    refetchInterval: HIT_LOG_REFRESH_MS,
  });
  const hits = (query.data ?? []).map(toRuleHitRow);
  return { query, hits };
}

/** 窗口内每条规则的命中数（由命中记录现算）。 */
export function hitCountsByRule(hits: RuleHitRow[]): Map<string, number> {
  return hits.reduce<Map<string, number>>((acc, hit) => acc.set(hit.ruleId, (acc.get(hit.ruleId) ?? 0) + 1), new Map());
}

export function RuleHitLogCard({ hits, loading, failed }: { hits: RuleHitRow[]; loading: boolean; failed: boolean }) {
  return (
    <SectionCard title={`最近 ${HIT_LOG_LIMIT} 次触发`} hint="规则被触发后做了什么、成没成">
      {failed ? (
        <Alert
          type="info"
          showIcon
          message="命中记录接口未接入"
          description="命中记录走 /api/v1/metrics/events?kind=reflex_action_ms——接通 core metrics 网关后这里出现执行记录。"
        />
      ) : (
        <Table<RuleHitRow>
          rowKey="key"
          size="small"
          columns={hitColumns}
          dataSource={hits}
          loading={loading}
          pagination={false}
          locale={{ emptyText: '还没有命中记录——规则被触发后这里会按时间倒序出现' }}
        />
      )}
    </SectionCard>
  );
}
