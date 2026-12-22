/**
 * 选中事件详情面板（DevTools 右栏）：Overview 结构化字段 / Payload JSON 树
 * （搜索命中高亮并展开，__media 摘要特显走 JsonTree）。
 */
import { useState, type ReactNode } from 'react';
import { Empty, Input, Tabs, Tag, Tooltip, Typography } from 'antd';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';
import { JsonTree } from './JsonTree';
import { formatBytes, formatClock, type TraceEvent } from './traceModel';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

export interface TraceDetailPanelProps {
  event: TraceEvent | null;
  /** 由页面按 ACK 台账推导（committed===false 或超宽限期无 ACK 的 input.unit）。 */
  unacked: boolean;
}

function OverviewRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '96px 1fr', gap: 8, padding: '5px 0', borderBottom: `1px solid ${BORDER_SUBTLE}` }}>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {label}
      </Typography.Text>
      <span style={{ ...mono, wordBreak: 'break-all' }}>{children}</span>
    </div>
  );
}

export function TraceDetailPanel({ event, unacked }: TraceDetailPanelProps) {
  const [search, setSearch] = useState('');

  if (event === null) {
    return (
      <div style={{ display: 'grid', placeItems: 'center', height: '100%', padding: 24 }}>
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="点时间轴色块或列表行，这里展开事件详情"
        />
      </div>
    );
  }

  const ackCell =
    event.committed === false || unacked ? (
      <Tooltip title="未确认（无 ACK）">
        <span style={{ color: STATUS_CRITICAL }}>⚠ 未确认（无 ACK）</span>
      </Tooltip>
    ) : event.committed === true ? (
      <span>已确认</span>
    ) : (
      <span style={{ color: TEXT_SECONDARY }}>—（非 unit 确认帧）</span>
    );

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, padding: '8px 16px' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', paddingBottom: 8 }}>
        <Tag bordered={false}>{event.direction === 'up' ? '↑ 上行' : '↓ 下行'}</Tag>
        <Typography.Text strong style={mono}>
          {event.eventType}
        </Typography.Text>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {formatClock(event.createdAt)}
        </Typography.Text>
      </div>
      <Tabs
        size="small"
        style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        items={[
          {
            key: 'overview',
            label: 'Overview',
            children: (
              <div>
                <OverviewRow label="会话">{event.sessionId}</OverviewRow>
                <OverviewRow label="generation">{event.generation}</OverviewRow>
                <OverviewRow label="ordinal">{event.ordinal}</OverviewRow>
                <OverviewRow label="unit#">{event.unitIndex ?? '—'}</OverviewRow>
                <OverviewRow label="ACK">{ackCell}</OverviewRow>
                <OverviewRow label="大小">
                  {formatBytes(event.sizeBytes)}
                  <span style={{ color: TEXT_SECONDARY }}>（原始 {event.sizeBytes.toLocaleString('zh-CN')} B，媒体已摘要化）</span>
                </OverviewRow>
                <OverviewRow label="时间">
                  {formatClock(event.createdAt)}
                  <span style={{ color: TEXT_SECONDARY }}> · epoch {event.createdAt}</span>
                </OverviewRow>
              </div>
            ),
          },
          {
            key: 'payload',
            label: 'Payload',
            children: (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, height: '100%', minHeight: 0 }}>
                <Input
                  allowClear
                  size="small"
                  placeholder="搜索 key/值——命中高亮并自动展开"
                  value={search}
                  onChange={(changeEvent) => setSearch(changeEvent.target.value)}
                />
                <div style={{ flex: 1, minHeight: 0, overflow: 'auto', maxHeight: '48vh' }}>
                  <JsonTree value={event.payload} search={search} />
                </div>
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
