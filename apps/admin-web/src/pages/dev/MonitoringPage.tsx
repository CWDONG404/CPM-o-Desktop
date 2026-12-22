/**
 * 监控页（architecture.md §12.5：性能是本项目第一目标）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=性能哨兵：音频时钟与委派链路的健康仪表；受众=CPM-o Desktop 开发者/实验者；
 *   唯一任务=一眼判断「时钟稳不稳、慢在哪一段」。
 * - 签名元素（唯一）=委派全链路逐段拆分条（SegmentBar，身份色 Okabe-Ito 子集）；
 *   其余全部 stat tile / 表格，安静克制。
 * - 反模板自查：无米白+陶土、无暗底荧光、无渐变 hero 大数字（tile 数值是验收
 *   要求的直接读出，非装饰）；状态色只用于哨兵与告警且带图标+文字。
 * - 否决过的方向：ECharts 甘特图（重依赖 + 当前数据密度不值得）、双 y 轴趋势图
 *   （规范 §6.4 禁止）；等 unit 流真实数据量上来后再评估专用时间轴组件。
 */
import {
  AlertOutlined,
  CheckCircleOutlined,
  CloseCircleOutlined,
  WarningOutlined,
} from '@ant-design/icons';
import { Alert, Badge, Card, Col, Empty, Row, Space, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import type { DelegationTrace, MetricAlert, MetricsSummary } from '../../types/api';
import { CounterTile, StatTileRow } from '../../components/metrics/StatTile';
import { SegmentBar, SegmentLegend } from '../../components/metrics/SegmentBar';
import { PageHeader } from '../../components/PageHeader';
import { LoadError, PageLoading } from '../../components/LoadState';
import { Spin, Table } from 'antd';
import { useDelegationTraces, useMetricsAlerts, useMetricsLive, useMetricsSummary } from '../../hooks/useMetrics';
import type { LiveMetricEvent } from '../../hooks/useMetrics';
import { IdText } from '../../components/IdText';
import { TurnTracesPanel } from '../../components/metrics/TurnTracesPanel';
import {
  FONT_UTILITY,
  SEGMENT_LABELS,
  STATUS_CRITICAL,
  STATUS_CRITICAL_BG,
  STATUS_OK,
  STATUS_OK_BG,
  STATUS_WARNING,
  STATUS_WARNING_BG,
} from '../../theme/tokens';

const TRACES_LIMIT = 12;
const LIVE_TABLE_SIZE = 12;

// ─── event-loop lag 哨兵（音频时钟红线的看门狗） ───────────────

type SentinelLevel = 'ok' | 'warning' | 'critical';

function sentinelLevel(summary: MetricsSummary, alerts: MetricAlert[]): SentinelLevel {
  const lagAlert = alerts.find((alert) => alert.metric === 'event_loop_lag_ms');
  if (lagAlert) return lagAlert.severity === 'critical' ? 'critical' : 'warning';
  return summary.eventLoopLag.count > 0 ? 'ok' : 'ok';
}

const SENTINEL_STYLE: Record<SentinelLevel, { color: string; bg: string; icon: JSX.Element; text: string }> = {
  ok: { color: STATUS_OK, bg: STATUS_OK_BG, icon: <CheckCircleOutlined />, text: '音频时钟健康' },
  warning: { color: STATUS_WARNING, bg: STATUS_WARNING_BG, icon: <WarningOutlined />, text: '时钟有掉拍风险' },
  critical: { color: STATUS_CRITICAL, bg: STATUS_CRITICAL_BG, icon: <CloseCircleOutlined />, text: '时钟告急' },
};

function ClockSentinel({ summary, alerts }: { summary: MetricsSummary; alerts: MetricAlert[] }) {
  const level = sentinelLevel(summary, alerts);
  const style = SENTINEL_STYLE[level];
  const lag = summary.eventLoopLag;
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 16px',
        borderRadius: 6,
        background: style.bg,
        color: style.color,
        border: `1px solid ${style.color}22`,
      }}
    >
      <span style={{ fontSize: 18 }}>{style.icon}</span>
      <Typography.Text strong style={{ color: style.color }}>
        {style.text}
      </Typography.Text>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 13 }}>
        event-loop lag P99 {lag.count > 0 ? `${Math.round(lag.p99)}ms` : '—'} · P50{' '}
        {lag.count > 0 ? `${Math.round(lag.p50)}ms` : '—'} · max {lag.count > 0 ? `${Math.round(lag.max)}ms` : '—'}
      </span>
    </div>
  );
}

// ─── 委派全链路（签名元素） ────────────────────────────────────

const TRACE_STATUS_TAG: Record<string, { color: string; text: string }> = {
  done: { color: 'green', text: '完成' },
  failed: { color: 'red', text: '失败' },
};

const formatTraceMs = (value: number): string =>
  value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;

/**
 * 逐段毫秒明细行：按段类别归并（多轮工具/模型段合计并标段数），末尾给总时长。
 * 例：「排队 1ms · 模型推理 13.2s · 工具执行 2.4s（3 段） · 回填 0.2s · 开口 1.0s · 总 16.4s」。
 */
function segmentBreakdownText(trace: DelegationTrace, total: number): string {
  const parts: string[] = [];
  for (const kind of Object.keys(SEGMENT_LABELS)) {
    const matched = trace.segments.filter((segment) => segment.kind === kind);
    if (matched.length === 0) continue;
    const sum = matched.reduce((acc, segment) => acc + segment.value, 0);
    parts.push(`${SEGMENT_LABELS[kind]} ${formatTraceMs(sum)}${matched.length > 1 ? `（${matched.length} 段）` : ''}`);
  }
  parts.push(`总 ${formatTraceMs(total)}`);
  return parts.join(' · ');
}

function DelegationTraces({ traces }: { traces: DelegationTrace[] }) {
  if (traces.length === 0) {
    return (
      <Empty
        description="还没有后台任务记录——跑一次会话就能在这里看到全链路逐段拆分"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  const maxTotal = Math.max(...traces.map((trace) => trace.totalMs ?? trace.segments.reduce((a, s) => a + s.value, 0)), 1);
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <SegmentLegend />
      {traces.map((trace) => {
        const total = trace.totalMs ?? trace.segments.reduce((acc, item) => acc + item.value, 0);
        const status = trace.status !== undefined ? TRACE_STATUS_TAG[trace.status] : undefined;
        // 条宽随端到端时长成比例（横向表达时间）
        const widthPercent = Math.max((total / maxTotal) * 100, 8);
        return (
          <div key={trace.delegationId}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 2 }}>
              <IdText value={trace.delegationId} />
              {status && <Tag color={status.color}>{status.text}</Tag>}
              {trace.rounds !== undefined && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {trace.rounds} 轮
                </Typography.Text>
              )}
              <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 'auto', fontFamily: FONT_UTILITY }}>
                总 {formatTraceMs(total)} · {new Date(trace.startedAt).toLocaleTimeString()}
              </Typography.Text>
            </div>
            <div style={{ width: `${widthPercent}%`, minWidth: 120 }}>
              <SegmentBar segments={trace.segments} totalMs={total} />
            </div>
            {/* 逐段毫秒直接列出（段内放不下，统一在段条下方给全量数字） */}
            <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: FONT_UTILITY, display: 'block', marginTop: 2 }}>
              {segmentBreakdownText(trace, total)}
            </Typography.Text>
          </div>
        );
      })}
    </Space>
  );
}

// ─── 实时事件流（WS） ─────────────────────────────────────────

const LIVE_COLUMNS = [
  {
    title: '时间',
    dataIndex: 'ts',
    width: 110,
    render: (ts: number) => (
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{new Date(ts).toLocaleTimeString()}</span>
    ),
  },
  {
    title: '指标',
    dataIndex: 'kind',
    width: 180,
    render: (kind: string) => <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{kind}</span>,
  },
  {
    title: '值',
    dataIndex: 'value',
    width: 100,
    render: (value?: number) => (
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{value !== undefined ? Math.round(value * 100) / 100 : '—'}</span>
    ),
  },
  {
    title: '关联',
    dataIndex: 'refId',
    render: (refId?: string) => <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{refId ?? ''}</span>,
  },
];

// ─── 页面 ─────────────────────────────────────────────────────

/**
 * 告警阈值所在：metrics 配置面归「诊断」组的「开发者选项」块（settingsSections.ts），分组标题用注册表 label「监控」。
 * 深链 /settings?ns=metrics：在当前页上方开设置弹窗并定位到该面（pages/SettingsDeepLink）。
 */
const METRICS_SETTINGS_HREF = '/settings?ns=metrics';

/** 一条阈值告警：人话描述 + 当前值 / 阈值 + 去设置调阈值的深链。 */
export function MetricThresholdAlert({ alert }: { alert: MetricAlert }) {
  return (
    <Alert
      type={alert.severity === 'critical' ? 'error' : 'warning'}
      showIcon
      icon={<AlertOutlined />}
      message={alert.message}
      description={
        <>
          当前 {alert.value}ms / 阈值 {alert.threshold}ms（阈值可在
          <Link to={METRICS_SETTINGS_HREF} data-href={METRICS_SETTINGS_HREF}>
            「设置 › 开发者 › 开发者选项 › 监控」
          </Link>
          调整）
        </>
      }
    />
  );
}

export default function MonitoringPage() {
  const summaryQuery = useMetricsSummary();
  const alertsQuery = useMetricsAlerts();
  const tracesQuery = useDelegationTraces(TRACES_LIMIT);
  const live = useMetricsLive();

  if (summaryQuery.isLoading) return <PageLoading />;
  if (summaryQuery.error) {
    return (
      <LoadError
        title="监控数据"
        hint="监控走 /api/v1/metrics/*——请确认 admin-server 已随 @cpmo/core（metrics 插件）启动，稍后重试。"
        error={summaryQuery.error}
        onRetry={() => void summaryQuery.refetch()}
      />
    );
  }
  const summary = summaryQuery.data;
  if (!summary) return null;
  const alerts = alertsQuery.data ?? [];
  const toolSuccessRate =
    summary.toolCalls > 0 ? `${Math.round(((summary.toolCalls - summary.toolFailures) / summary.toolCalls) * 100)}%` : '—';

  return (
    <div>
      <PageHeader title="监控" description="性能哨兵：音频时钟与后台任务链路的健康仪表（时钟稳不稳、慢在哪一段）" />
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ClockSentinel summary={summary} alerts={alerts} />

      {alerts.length > 0 && (
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          {alerts.map((alert) => (
            <MetricThresholdAlert key={alert.id} alert={alert} />
          ))}
        </Space>
      )}

      {/* 四张时延卡同时没样本时合成一行（StatTileRow） */}
      <StatTileRow
        items={[
          { title: 'unit ACK 往返', stats: summary.unitRtt },
          { title: '首响（回填 → 开口）', stats: summary.firstResponse },
          { title: '一句话时延', stats: summary.sentence },
          { title: '后台任务端到端', stats: summary.delegationTotal },
        ]}
      />

      <Row gutter={[12, 12]}>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile
            title="后台任务并发"
            value={summary.gauges.delegation_running ?? 0}
            hint={`窗口内失败 ${summary.delegationFailed}`}
          />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile title="工具成功率" value={toolSuccessRate} hint={`调用 ${summary.toolCalls} 次`} />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile title="规则命中" value={summary.ruleHits} hint={`输入过滤丢弃 ${summary.g1Drops}`} />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile title="数据分发丢帧" value={summary.forkDropped} hint="慢消费者只丢自己的帧" />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile title="unit 丢弃" value={summary.unitDropped} hint="ACK 队列满挤掉的最旧 unit" />
        </Col>
        <Col xs={12} sm={8} lg={4}>
          <CounterTile title="总线速率" value={summary.busPerMinute} hint="条 / 分钟" />
        </Col>
      </Row>

      <Card
        size="small"
        title="后台任务全链路逐段拆分"
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            最近 {TRACES_LIMIT} 条 · 条宽与端到端时长成正比 · 段条下方列逐段毫秒
          </Typography.Text>
        }
      >
        {tracesQuery.isLoading ? <Spin /> : <DelegationTraces traces={tracesQuery.data ?? []} />}
      </Card>

      {/* 端到端回合：一次交互回合一条 trace（说完→检出→后台各段→回填→开口），
          含对话成功率 stat tile 与 Grafana/Tempo 外链（otel 导出打开时） */}
      <TurnTracesPanel />

      <Card
        size="small"
        title={
          <Space>
            实时事件流
            <Badge
              status={live.connected ? 'success' : 'default'}
              text={
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {live.connected ? 'WS 已连接' : 'WS 未连接'}
                </Typography.Text>
              }
            />
          </Space>
        }
      >
        <Table<LiveMetricEvent>
          rowKey={(event) => event.seq}
          size="small"
          columns={LIVE_COLUMNS}
          dataSource={live.events.slice(0, LIVE_TABLE_SIZE)}
          pagination={false}
          locale={{ emptyText: '等待新指标事件——有会话活动时这里会实时滚动' }}
        />
      </Card>
      </Space>
    </div>
  );
}
