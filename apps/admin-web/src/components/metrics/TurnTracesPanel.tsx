/**
 * 监控页「端到端回合」区块（一次交互回合一条 trace）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 回答的唯一问题：「一个回合从用户说完到听到回答花了多久、慢在哪一段」；
 * - 形态：成功率 stat tile + 回合表格（行内展开逐段毫秒明细，span 按时间序缩进列出，
 *   段色沿用委派段既有色义——同一语义同一色，不新增色相）；
 * - closure 五态对齐 agent_turns_total 指标；成功率公式
 *   completed / (completed+interrupted+flushed+rejected)，superseded 不计入；
 * - otel 导出打开且配置了 Grafana 地址时，每行出「在 Grafana 打开」外链
 *   （同一 traceId 直查 Tempo）。
 */
import { ExportOutlined } from '@ant-design/icons';
import { Card, Col, Empty, Row, Space, Spin, Table, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import type { TurnClosure, TurnSpan, TurnTrace, TurnTraceOtelInfo, TurnTraceStats } from '../../types/api';
import { IdText } from '../IdText';
import { CounterTile } from './StatTile';
import { useTurnTraceStats, useTurnTraces } from '../../hooks/useTurnTraces';
import { ACCENT, FONT_UTILITY, SEGMENT_COLORS, SEGMENT_LABELS, TEXT_SECONDARY } from '../../theme/tokens';

const TURNS_LIMIT = 12;
/** OTel 导出开关所在：otel 配置面归「开发者」组（key diagnostics）的「开发者选项」块（settingsSections.ts）；深链直达「导出开关」一行。 */
const OTEL_ENABLE_HREF = '/settings?ns=otel&field=enabled';

/** closure → 标签词与色（状态色只用于状态，词表全站一致）。 */
const CLOSURE_TAG: Record<TurnClosure, { color: string; text: string }> = {
  completed: { color: 'green', text: '完成' },
  interrupted: { color: 'orange', text: '打断' },
  flushed: { color: 'default', text: '冲掉' },
  rejected: { color: 'red', text: '后端中断' },
  superseded: { color: 'default', text: '被顶替' },
};

/** span 名 → 界面词（委派段沿用既有词表；其余为回合专有段）。 */
function spanLabel(name: string): string {
  if (name.startsWith('tool:')) return `工具 ${name.slice('tool:'.length)}`;
  const known: Record<string, string> = {
    ...SEGMENT_LABELS,
    user_speech_end: '用户说完',
    detect: '说完 → 检出工具调用',
    to_first_speak: '说完 → 开口',
    first_response_ms: '回填 → 开口',
    sentence_ms: '一句话',
  };
  return known[name] ?? name;
}

function spanColor(name: string): string {
  if (name.startsWith('tool:')) return SEGMENT_COLORS.delegation_tool_ms ?? ACCENT;
  return SEGMENT_COLORS[name] ?? ACCENT;
}

function formatMs(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

/** Grafana Explore 外链：同一 traceId 直查 Tempo（前后各留 1 分钟时间窗）。 */
function grafanaTraceUrl(otel: TurnTraceOtelInfo, turn: TurnTrace): string {
  const from = turn.startedAt - 60_000;
  const to = turn.startedAt + (turn.totalMs ?? 0) + 60_000;
  const left = {
    datasource: otel.tempoDatasourceUid,
    queries: [{ refId: 'A', query: turn.traceId, queryType: 'traceql' }],
    range: { from: String(from), to: String(to) },
  };
  return `${otel.grafanaBaseUrl.replace(/\/+$/, '')}/explore?left=${encodeURIComponent(JSON.stringify(left))}`;
}

/** 行内展开：span 树（根=回合，子段按时间序缩进；偏移与时长走 utility 等宽字）。 */
function SpanTree({ turn }: { turn: TurnTrace }) {
  const total = turn.totalMs ?? Math.max(...turn.spans.map((span) => span.startMs + span.durMs - turn.startedAt), 1);
  const row = (name: string, startMs: number, durMs: number, depth: number, key: string) => {
    const offset = Math.max(0, startMs - turn.startedAt);
    const widthPercent = total > 0 ? Math.min(100, Math.max((durMs / total) * 100, durMs > 0 ? 2 : 0)) : 0;
    return (
      <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '2px 0' }}>
        <span style={{ width: depth * 16 }} />
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: 2,
            background: depth === 0 ? TEXT_SECONDARY : spanColor(name),
            flexShrink: 0,
          }}
        />
        <span style={{ fontSize: 12, minWidth: 150 }}>{depth === 0 ? '回合' : spanLabel(name)}</span>
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: TEXT_SECONDARY, minWidth: 76 }}>
          +{formatMs(offset)}
        </span>
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12, minWidth: 64 }}>{formatMs(durMs)}</span>
        <div style={{ flex: 1, maxWidth: 260, height: 6, background: '#00000010', borderRadius: 3 }}>
          <div
            style={{
              marginLeft: `${total > 0 ? Math.min(100, (offset / total) * 100) : 0}%`,
              width: `${widthPercent}%`,
              height: 6,
              borderRadius: 3,
              background: depth === 0 ? TEXT_SECONDARY : spanColor(name),
            }}
          />
        </div>
      </div>
    );
  };
  return (
    <div>
      {row('turn', turn.startedAt, total, 0, 'root')}
      {turn.spans.map((span: TurnSpan, index: number) => row(span.name, span.startMs, span.durMs, 1, `${span.name}-${index}`))}
      {turn.traceparent !== undefined && (
        <Typography.Text type="secondary" style={{ fontSize: 11, fontFamily: FONT_UTILITY }}>
          MiniCPM-o 5.5 握手 traceparent：{turn.traceparent}（网关透传时 Tempo 可串起模型侧）
        </Typography.Text>
      )}
    </div>
  );
}

/** 成功率 stat tile（closure 五态计数 + 公式一眼可查）。 */
function SuccessRateTile({ stats }: { stats: TurnTraceStats | undefined }) {
  const rate = stats?.successRate ?? null;
  const counts = stats?.counts;
  return (
    <CounterTile
      title="对话成功率（1h）"
      value={rate === null ? '—' : `${(rate * 100).toFixed(1)}%`}
      hint={
        counts !== undefined
          ? `完成 ${counts.completed} · 打断 ${counts.interrupted} · 冲掉 ${counts.flushed} · 后端中断 ${counts.rejected} · 被顶替 ${counts.superseded}（不计入）`
          : '窗口内暂无回合'
      }
    />
  );
}

export function TurnTracesPanel() {
  const tracesQuery = useTurnTraces(TURNS_LIMIT);
  const statsQuery = useTurnTraceStats();
  const otel = tracesQuery.data?.otel;
  const turns = tracesQuery.data?.turns ?? [];
  const showGrafanaLink = otel !== undefined && otel.enabled && otel.grafanaBaseUrl !== '';

  const columns = [
    {
      title: 'traceId',
      dataIndex: 'traceId',
      width: 130,
      render: (traceId: string) => <IdText value={traceId} head={8} />,
    },
    {
      title: '状态',
      key: 'closure',
      width: 100,
      render: (_: unknown, turn: TurnTrace) =>
        turn.status === 'running' ? (
          <Tag color="processing">进行中</Tag>
        ) : (
          <Tag color={CLOSURE_TAG[turn.closure ?? 'flushed'].color}>{CLOSURE_TAG[turn.closure ?? 'flushed'].text}</Tag>
        ),
    },
    {
      title: '总时长',
      key: 'totalMs',
      width: 90,
      render: (_: unknown, turn: TurnTrace) => (
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>
          {turn.totalMs !== undefined ? formatMs(turn.totalMs) : '—'}
        </span>
      ),
    },
    {
      title: '段数',
      key: 'spans',
      width: 60,
      render: (_: unknown, turn: TurnTrace) => (
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{turn.spans.length}</span>
      ),
    },
    {
      title: '开始时间',
      dataIndex: 'startedAt',
      width: 110,
      render: (startedAt: number) => (
        <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{new Date(startedAt).toLocaleTimeString()}</span>
      ),
    },
    ...(showGrafanaLink
      ? [
          {
            title: '',
            key: 'grafana',
            width: 140,
            render: (_: unknown, turn: TurnTrace) => (
              <Typography.Link href={grafanaTraceUrl(otel, turn)} target="_blank" style={{ fontSize: 12 }}>
                <ExportOutlined /> 在 Grafana 打开
              </Typography.Link>
            ),
          },
        ]
      : []),
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <SuccessRateTile stats={statsQuery.data} />
        </Col>
        <Col xs={24} lg={12}>
          <CounterTile
            title="成功率公式"
            value={<span style={{ fontSize: 14 }}>completed / (completed+interrupted+flushed+rejected)</span>}
            hint="对齐 agent_turns_total 的 closure 语义；superseded 是边界补偿，不计入分母"
          />
        </Col>
      </Row>
      <Card
        size="small"
        title="端到端回合"
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            最近 {TURNS_LIMIT} 个回合 · 展开行看逐段毫秒明细
            {otel !== undefined && !otel.enabled ? (
              <>
                （OTel 导出未开启，可在
                <Link to={OTEL_ENABLE_HREF} data-href={OTEL_ENABLE_HREF}>
                  「设置 › 开发者 › 开发者选项 › 链路追踪导出（OTel）」
                </Link>
                打开）
              </>
            ) : null}
          </Typography.Text>
        }
      >
        {tracesQuery.isLoading ? (
          <Spin />
        ) : turns.length === 0 ? (
          <Empty
            description="还没有回合记录——跑一次 core 会话（用户说完一句话即开一个回合）就能在这里看到端到端逐段拆分"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <Table<TurnTrace>
            rowKey={(turn) => turn.spanId}
            size="small"
            columns={columns}
            dataSource={turns}
            pagination={false}
            expandable={{ expandedRowRender: (turn) => <SpanTree turn={turn} /> }}
          />
        )}
      </Card>
    </Space>
  );
}
