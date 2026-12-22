/**
 * 前后台交互页（全站签名页，architecture.md §5 双工模型 / §7 委派）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=一次会话里前台时钟与后台委派怎么咬合；受众=CPM-o Desktop 开发者/演示观众；
 *   唯一任务=「回放一段会话：每一秒在干什么、每个委派慢在哪、两脑说了什么」。
 * - 签名元素（唯一）=unit 级甘特图 + 委派泳道的上下咬合（管理界面的全站签名，
 *   UI 规范 §一.3 点名）；AgentBus 消息流只做安静的侧栏清单。
 * - 反模板自查：无大数字 hero、无暗底荧光；lane 色块语义与工作台/监控全站唯一
 *   （theme/tokens LANE_COLORS），红色只给失败状态且带文字。
 * - 否决过的方向：ECharts 甘特（重依赖）；直接复用 workspace/UnitTimeline
 *   （其输入是实时 WS 的 UnitTickMessage，本页是台账回放聚合，形状不同——
 *   视觉语言对齐但独立实现）。
 *
 * 数据：/api/v1/wire/*（甘特聚合）、/api/v1/metrics/delegations（泳道）、
 *       /api/v1/bus/messages（两脑消息流真源：bus_messages 台账按会话过滤）。
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDownOutlined, ArrowUpOutlined } from '@ant-design/icons';
import { fetchBusMessages } from '../../api/admin';
import { Card, Col, Empty, Row, Select, Space, Spin, Switch, Table, Tag, Tooltip, Typography } from 'antd';
import { PageHeader } from '../../components/PageHeader';
import { RotationDiagCard, RotationTriggerButton } from '../../components/rotation/RotationDiagCard';
import { LoadError } from '../../components/LoadState';
import type { DelegationTrace, DelegationSegment } from '../../types/api';
import { SegmentBar, SegmentLegend } from '../../components/metrics/SegmentBar';
import { useDelegationTraces } from '../../hooks/useMetrics';
import { useWireSessions, useWireTrace } from '../../hooks/useWireTrace';
import type { TraceEvent } from '../../components/trace/traceModel';
import {
  ACCENT,
  BORDER_SUBTLE,
  FONT_UTILITY,
  LANE_COLORS,
  LANE_LABELS,
  SEGMENT_LABELS,
  SURFACE_SUBTLE,
  TEXT_SECONDARY,
} from '../../theme/tokens';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

// ─── unit 级甘特图（wire 事件按秒聚合，lane 色义同工作台） ────

/** 甘特窗口：最近 60 秒（与工作台 UNITS_WINDOW 对齐，1 格 = 1 unit = 1 秒）。 */
const GANTT_WINDOW_SEC = 60;
const GANTT_BLOCK_HEIGHT = 32;
/** 泳道条数上限（超出翻旧看监控页）。 */
const TRACES_LIMIT = 8;
/** 消息流条数上限（侧栏清单，新→旧）。 */
const BUS_FEED_MAX = 30;

type GanttLane = 'listen' | 'speak' | 'tool_call' | 'think';

/** lane 优先级（同秒多事件取最重的动作）：工具 > 说话 > 思考 > 聆听。 */
const LANE_PRIORITY: Record<GanttLane, number> = { tool_call: 3, speak: 2, think: 1, listen: 0 };

/** wire eventType → 甘特 lane（分类语义与 trace 台账 lane 对齐）。 */
function laneOfEvent(event: TraceEvent): GanttLane | null {
  const type = event.eventType;
  if (type.startsWith('response.tool_call') || type.startsWith('input.tool_result')) return 'tool_call';
  if (type.startsWith('response.spoken') || type.startsWith('response.output') || type.startsWith('response.audio')) {
    return 'speak';
  }
  if (type.includes('reasoning') || type.includes('think')) return 'think';
  if (type === 'input.unit' || type === 'response.unit.committed' || type === 'media.summary') return 'listen';
  return null; // session.init/created 等控制帧不占格
}

interface GanttSlot {
  /** epoch 秒。 */
  sec: number;
  lane: GanttLane | null;
  /** 该秒事件数（tooltip 用）。 */
  count: number;
}

/** 把 wire 事件聚成每秒一格：窗口右端 = endSec，向左 60 格。 */
function aggregateSlots(events: TraceEvent[], endSec: number): GanttSlot[] {
  const bySec = new Map<number, { lane: GanttLane | null; count: number }>();
  for (const event of events) {
    const sec = Math.floor(event.createdAt / 1000);
    if (sec <= endSec - GANTT_WINDOW_SEC || sec > endSec) continue;
    const lane = laneOfEvent(event);
    const bucket = bySec.get(sec) ?? { lane: null, count: 0 };
    bucket.count += 1;
    if (lane !== null && (bucket.lane === null || LANE_PRIORITY[lane] > LANE_PRIORITY[bucket.lane])) {
      bucket.lane = lane;
    }
    bySec.set(sec, bucket);
  }
  return Array.from({ length: GANTT_WINDOW_SEC }, (_, index) => {
    const sec = endSec - GANTT_WINDOW_SEC + 1 + index;
    const bucket = bySec.get(sec);
    return { sec, lane: bucket?.lane ?? null, count: bucket?.count ?? 0 };
  });
}

function UnitGantt({ events, follow }: { events: TraceEvent[]; follow: boolean }) {
  // 跟随实时：窗口右端每秒推进；关跟随则钉在台账最后一条事件
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    if (!follow) return;
    const timer = window.setInterval(() => setNowSec(Math.floor(Date.now() / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, [follow]);

  const lastEventSec = events.length > 0 ? Math.floor(events[events.length - 1]!.createdAt / 1000) : nowSec;
  const endSec = follow ? nowSec : lastEventSec;
  const slots = useMemo(() => aggregateSlots(events, endSec), [events, endSec]);

  return (
    <div>
      <div
        role="img"
        aria-label={`unit 甘特图：最近 ${GANTT_WINDOW_SEC} 秒的 lane 状态`}
        style={{ display: 'flex', gap: 2, alignItems: 'flex-end' }}
      >
        {slots.map((slot) => {
          const time = new Date(slot.sec * 1000).toLocaleTimeString('zh-CN', { hour12: false });
          const label = slot.lane !== null ? (LANE_LABELS[slot.lane] ?? slot.lane) : '无台账事件';
          const cell = (
            <div
              style={{
                height: GANTT_BLOCK_HEIGHT,
                borderRadius: 2,
                background: slot.lane !== null ? LANE_COLORS[slot.lane] : SURFACE_SUBTLE,
                border: slot.lane !== null ? 'none' : `1px dashed ${BORDER_SUBTLE}`,
              }}
            />
          );
          return (
            <Tooltip key={slot.sec} title={`${time} · ${label} · ${slot.count} 条事件`} mouseEnterDelay={0}>
              <div style={{ flex: 1, minWidth: 0 }}>{cell}</div>
            </Tooltip>
          );
        })}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', marginTop: 8, gap: 16, flexWrap: 'wrap' }}>
        {(['listen', 'speak', 'tool_call', 'think'] as const).map((lane) => (
          <span key={lane} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <span style={{ width: 10, height: 10, borderRadius: 2, background: LANE_COLORS[lane], display: 'inline-block' }} />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {LANE_LABELS[lane]}
            </Typography.Text>
          </span>
        ))}
        <Typography.Text type="secondary" style={{ ...mono, marginLeft: 'auto', color: TEXT_SECONDARY }}>
          1 格 = 1 秒 · {follow ? '窗口跟随时钟推进' : '窗口钉在最后一条台账事件'}
        </Typography.Text>
      </div>
    </div>
  );
}

// ─── 委派任务泳道（逐段 trace，点击展开明细） ─────────────────

const TRACE_STATUS_TAG: Record<string, { color: string; text: string }> = {
  done: { color: 'green', text: '完成' },
  failed: { color: 'red', text: '失败' },
};

function formatMs(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

function SegmentDetail({ segments }: { segments: DelegationSegment[] }) {
  const columns = [
    {
      title: '段',
      dataIndex: 'kind',
      render: (kind: string) => SEGMENT_LABELS[kind] ?? kind,
    },
    {
      title: '时长',
      dataIndex: 'value',
      width: 90,
      render: (value: number) => <span style={mono}>{formatMs(value)}</span>,
    },
    {
      title: '记录时刻',
      dataIndex: 'ts',
      width: 110,
      render: (ts: number) => <span style={mono}>{new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })}</span>,
    },
    {
      title: '附加',
      dataIndex: 'payload',
      ellipsis: true,
      render: (payload?: Record<string, unknown>) =>
        payload !== undefined ? <span style={mono}>{JSON.stringify(payload)}</span> : '—',
    },
  ];
  return (
    <Table<DelegationSegment>
      size="small"
      rowKey={(segment) => `${segment.kind}-${segment.ts}`}
      columns={columns}
      dataSource={segments}
      pagination={false}
      style={{ marginTop: 8 }}
    />
  );
}

function DelegationLanes({ traces }: { traces: DelegationTrace[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  if (traces.length === 0) {
    return (
      <Empty
        description="还没有后台任务记录——发起一次 delegate_task 就能在这里看到逐段泳道"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  const maxTotal = Math.max(
    ...traces.map((trace) => trace.totalMs ?? trace.segments.reduce((acc, item) => acc + item.value, 0)),
    1,
  );
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <SegmentLegend />
      {traces.map((trace) => {
        const total = trace.totalMs ?? trace.segments.reduce((acc, item) => acc + item.value, 0);
        const status = trace.status !== undefined ? TRACE_STATUS_TAG[trace.status] : undefined;
        const expanded = expandedId === trace.delegationId;
        return (
          <div
            key={trace.delegationId}
            role="button"
            tabIndex={0}
            aria-expanded={expanded}
            onClick={() => setExpandedId(expanded ? null : trace.delegationId)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setExpandedId(expanded ? null : trace.delegationId);
              }
            }}
            style={{
              cursor: 'pointer',
              borderRadius: 6,
              padding: '6px 8px',
              border: `1px solid ${expanded ? ACCENT : 'transparent'}`,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 2 }}>
              <Typography.Text style={mono}>{trace.delegationId}</Typography.Text>
              {status && <Tag color={status.color}>{status.text}</Tag>}
              {trace.rounds !== undefined && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {trace.rounds} 轮
                </Typography.Text>
              )}
              <Typography.Text type="secondary" style={{ ...mono, marginLeft: 'auto' }}>
                {formatMs(total)} · {new Date(trace.startedAt).toLocaleTimeString('zh-CN', { hour12: false })}
              </Typography.Text>
            </div>
            {/* 条宽随端到端时长成比例（横向表达时间，泳道纪律 §6.7） */}
            <div style={{ width: `${Math.max((total / maxTotal) * 100, 8)}%`, minWidth: 120 }}>
              <SegmentBar segments={trace.segments} totalMs={total} />
            </div>
            {expanded && <SegmentDetail segments={trace.segments} />}
          </div>
        );
      })}
    </Space>
  );
}

// ─── AgentBus 消息流（GET /bus/messages 台账真源，安静侧栏） ─────

/** 消息流刷新周期（跟随实时开启时）。 */
const BUS_FEED_REFRESH_MS = 2_000;

/** source → 发信方标签（brain=任务模型侧；其余按节点名原样示出，语义不虚构）。 */
function busSourceTag(source: string): JSX.Element {
  if (source === 'brain' || source === 'sub-agent') {
    return (
      <Tag icon={<ArrowDownOutlined />} color="blue">
        任务模型侧 · {source}
      </Tag>
    );
  }
  if (source === 'cerebellum' || source === 'interaction-bridge') {
    return <Tag icon={<ArrowUpOutlined />}>语音模型侧 · {source}</Tag>;
  }
  return <Tag>{source}</Tag>;
}

function BusFeed({ sessionId, follow }: { sessionId: string | undefined; follow: boolean }) {
  const feedQuery = useQuery({
    queryKey: ['bus-messages', sessionId],
    queryFn: () => fetchBusMessages({ ...(sessionId !== undefined ? { sessionId } : {}), limit: BUS_FEED_MAX }),
    retry: false,
    refetchInterval: follow ? BUS_FEED_REFRESH_MS : false,
  });
  if (feedQuery.error != null) {
    return (
      <Empty
        description="总线台账接口未接入（/api/v1/bus/messages 需随 core 启动）"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  const feed = feedQuery.data ?? [];
  if (feed.length === 0) {
    return (
      <Empty
        description={
          sessionId !== undefined
            ? '该会话暂无总线消息——后台任务/定时触发/子智能体收尾会在这里滚动'
            : '暂无总线消息——后台任务或回填发生时会在这里滚动'
        }
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  return (
    <div style={{ maxHeight: 520, overflowY: 'auto' }}>
      {feed.map((message) => (
        <div
          key={message.id}
          style={{ display: 'flex', gap: 8, padding: '8px 2px', borderBottom: `1px solid ${SURFACE_SUBTLE}` }}
        >
          <span style={{ ...mono, color: TEXT_SECONDARY, width: 62, flexShrink: 0 }}>
            {new Date(message.createdAt).toLocaleTimeString('zh-CN', { hour12: false })}
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {busSourceTag(message.source)}
              <Typography.Text style={{ ...mono, color: TEXT_SECONDARY }}>{message.topic}</Typography.Text>
            </div>
            <Typography.Text type="secondary" style={{ fontSize: 12, wordBreak: 'break-all' }}>
              {message.summary}
            </Typography.Text>
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── 页面装配 ─────────────────────────────────────────────────

export default function InteractionPage() {
  const sessionsQuery = useWireSessions();
  const [selectedSession, setSelectedSession] = useState<string | undefined>(undefined);
  const [follow, setFollow] = useState(true);

  const sessions = sessionsQuery.data ?? [];
  // 未手选时默认跟最新会话（台账新→旧）
  const sessionId = selectedSession ?? sessions[0]?.sessionId;
  const trace = useWireTrace({ sessionId, generation: undefined, direction: undefined }, follow);
  const tracesQuery = useDelegationTraces(TRACES_LIMIT);

  if (sessionsQuery.isLoading) return <Spin style={{ display: 'block', margin: '80px auto' }} />;
  if (sessionsQuery.error != null) {
    return (
      <LoadError
        title="前后台交互数据"
        hint="回放走 /api/v1/wire/*——请确认 admin-server 已随 @cpmo/core（wire-ledger）启动，稍后重试。"
        error={sessionsQuery.error}
        onRetry={() => void sessionsQuery.refetch()}
      />
    );
  }

  const controls = (
    <Space size={12} wrap>
      <Select
        style={{ minWidth: 260 }}
        placeholder="选择会话"
        value={sessionId}
        onChange={setSelectedSession}
        options={sessions.map((session) => ({
          value: session.sessionId,
          label: `${session.sessionId} · ${session.eventCount} 条 · ${new Date(session.lastAt).toLocaleTimeString('zh-CN', { hour12: false })}`,
        }))}
        notFoundContent="暂无会话台账——先跑一次前台会话"
        aria-label="选择要回放的会话"
      />
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <Switch size="small" checked={follow} onChange={setFollow} aria-label="跟随实时" />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          跟随实时（1s）
        </Typography.Text>
      </span>
    </Space>
  );

  return (
    <div>
      <PageHeader title="前后台交互" description="unit 级时间轴 + 后台任务泳道：语音模型与任务模型怎么接力（全站签名页之一）" extra={<RotationTriggerButton />} />
      <Row gutter={[14, 14]} align="top">
      <Col xs={24} xl={16}>
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <Card
            size="small"
            title="unit 甘特图"
            extra={controls}
          >
            {sessionId === undefined ? (
              <Empty description="还没有会话记录——连接一次会话后回来回放" image={Empty.PRESENTED_IMAGE_SIMPLE} />
            ) : trace.loading ? (
              <Spin style={{ display: 'block', margin: '24px auto' }} />
            ) : (
              <UnitGantt events={trace.events} follow={follow} />
            )}
          </Card>
          <Card size="small" title="后台任务泳道" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>点击一条展开逐段明细</Typography.Text>}>
            {tracesQuery.isLoading ? (
              <Spin style={{ display: 'block', margin: '24px auto' }} />
            ) : (
              <DelegationLanes traces={tracesQuery.data ?? []} />
            )}
          </Card>
        </Space>
      </Col>
      <Col xs={24} xl={8}>
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          {/* 记忆延续状态（当前活跃会话；每 3 秒刷新）——与页头「立即压缩并切换」配对 */}
          <RotationDiagCard />
          <Card size="small" title="两脑消息流" extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>AgentBus 台账 · 当前会话</Typography.Text>}>
            <BusFeed sessionId={sessionId} follow={follow} />
          </Card>
        </Space>
      </Col>
      </Row>
    </div>
  );
}
