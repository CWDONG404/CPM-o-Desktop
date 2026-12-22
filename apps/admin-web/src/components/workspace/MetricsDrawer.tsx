/**
 * 工作台指标抽屉（右侧可收起）：高频指标不出工作台——说着话就能瞄一眼
 * 首响/lag/告警、委派泳道与链路拓扑缩略，不用切页。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=驾驶舱右手边的仪表翻板；受众=正在会话中的开发者；唯一任务=
 *   「不离开工作台确认链路健康与慢在哪」。
 * - 无新签名元素：三个 tab 全部复用既有组件（StatTile/SegmentBar/TopologyDiagram
 *   mini）——复用纪律 §7.3，一处实现全站复用，色义不变。
 * - 反模板自查：抽屉不加 hero 数字、不造新图；无遮罩（mask=false）——
 *   会话操作（打断/静音）必须始终可点。
 * - 否决过的方向：常驻右栏（挤压转写流宽度，低频指标不配常驻首屏）；
 *   浮动小窗（与全局会话 Dock 抢右下角）。
 * - 轮询纪律：内容仅在抽屉展开时挂载（destroyOnClose），收起即停轮询。
 */
import { useState } from 'react';
import { LineChartOutlined, RightOutlined } from '@ant-design/icons';
import { Button, Col, Drawer, Empty, Row, Space, Spin, Tabs, Tag, Typography } from 'antd';
import { Link } from 'react-router-dom';
import { useDelegationTraces, useMetricsAlerts, useMetricsSummary } from '../../hooks/useMetrics';
import { useTopology } from '../../hooks/useTopology';
import { CounterTile, StatTile } from '../metrics/StatTile';
import { SegmentBar, SegmentLegend } from '../metrics/SegmentBar';
import { TopologyDiagram } from '../topology/TopologyDiagram';
import { FONT_UTILITY } from '../../theme/tokens';

const DRAWER_WIDTH = 420;
const TRACES_LIMIT = 8;

/** tab 1：监控摘要（首响/lag/告警数——监控页 tile 的口袋版）。 */
function SummaryTab() {
  const summary = useMetricsSummary();
  const alerts = useMetricsAlerts();
  if (summary.isLoading) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  if (summary.error !== null || summary.data === undefined) {
    return <Typography.Text type="secondary">监控数据未接入——admin-server 随 @cpmo/core 启动后可用。</Typography.Text>;
  }
  const alertCount = (alerts.data ?? []).length;
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Row gutter={[12, 12]}>
        <Col span={12}>
          <StatTile title="首响时延" stats={summary.data.firstResponse} />
        </Col>
        <Col span={12}>
          <StatTile title="event-loop lag" stats={summary.data.eventLoopLag} />
        </Col>
        <Col span={12}>
          <CounterTile
            title="告警数"
            value={alertCount}
            hint={alertCount > 0 ? '有未消化的阈值告警' : '暂无告警'}
          />
        </Col>
        <Col span={12}>
          <StatTile title="一句话时延" stats={summary.data.sentence} />
        </Col>
      </Row>
      <Link to="/monitoring">
        <Button size="small" icon={<RightOutlined />}>
          去监控页看全量
        </Button>
      </Link>
    </Space>
  );
}

/** tab 2：委派泳道（最近若干条全链路逐段拆分，复用 SegmentBar）。 */
function DelegationTab() {
  const traces = useDelegationTraces(TRACES_LIMIT);
  if (traces.isLoading) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  const list = traces.data ?? [];
  if (list.length === 0) {
    return (
      <Empty
        description="还没有后台任务记录——对话中让助手办点事，泳道就会出现"
        image={Empty.PRESENTED_IMAGE_SIMPLE}
      />
    );
  }
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <SegmentLegend />
      {list.map((trace) => {
        const total = trace.totalMs ?? trace.segments.reduce((acc, item) => acc + item.value, 0);
        return (
          <div key={trace.delegationId}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 2 }}>
              <Typography.Text style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>
                {trace.delegationId}
              </Typography.Text>
              {trace.status === 'failed' && <Tag color="red">失败</Tag>}
              <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 'auto', fontFamily: FONT_UTILITY }}>
                {total >= 10_000 ? `${(total / 1000).toFixed(1)}s` : `${Math.round(total)}ms`}
              </Typography.Text>
            </div>
            <SegmentBar segments={trace.segments} totalMs={trace.totalMs} />
          </div>
        );
      })}
    </Space>
  );
}

/** tab 3：拓扑缩略（Dashboard 同款只读 mini 图）。 */
function TopologyTab() {
  const topology = useTopology();
  if (topology.isLoading) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  if (topology.error !== null || topology.data === undefined) {
    return <Typography.Text type="secondary">拓扑数据未接入——admin-server 随 @cpmo/core 启动后可用。</Typography.Text>;
  }
  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Link to="/topology" aria-label="打开链路拓扑页" style={{ display: 'block' }}>
        <TopologyDiagram snapshot={topology.data} mini />
      </Link>
      <Link to="/topology">
        <Button size="small" icon={<RightOutlined />}>
          打开拓扑页
        </Button>
      </Link>
    </Space>
  );
}

export function MetricsDrawer() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        icon={<LineChartOutlined />}
        aria-label="打开指标抽屉"
        onClick={() => setOpen(true)}
        style={{
          position: 'fixed',
          right: 0,
          top: '45%',
          zIndex: 100,
          borderTopRightRadius: 0,
          borderBottomRightRadius: 0,
          boxShadow: '0 2px 8px rgba(15, 23, 42, 0.12)',
        }}
      >
        指标
      </Button>
      <Drawer
        title="指标速览"
        placement="right"
        width={DRAWER_WIDTH}
        open={open}
        mask={false}
        destroyOnClose
        onClose={() => setOpen(false)}
      >
        <Tabs
          size="small"
          items={[
            { key: 'summary', label: '监控摘要', children: <SummaryTab /> },
            { key: 'delegation', label: '后台任务泳道', children: <DelegationTab /> },
            { key: 'topology', label: '拓扑缩略', children: <TopologyTab /> },
          ]}
        />
      </Drawer>
    </>
  );
}
