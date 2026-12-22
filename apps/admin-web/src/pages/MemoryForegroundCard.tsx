/**
 * 记忆页底部「前台会话记忆」卡（pages/MemoryPage）：每个前台会话的压缩状态、最新窗口摘要与事件记忆（展开看事件明细）。
 * 压缩失败给一句人话（utils/memoryDisplay.compressionErrorText）+「检查任务模型配置」入口，原始错误码点「详情」展开。
 * 「压缩设置」打开本页设置抽屉并落到 foreground-memory（X2：记忆参数的家在记忆页）；压缩模型 = 任务模型，仍去设置弹窗。
 * 文案全部走 i18n memory.foreground。
 */
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Card, Table, Tag, Typography } from 'antd';
import type { ForegroundMemoryEvent, ForegroundMemoryView } from '@cpmo/protocol';
import { FeatureSettingsLink } from '../components/settings/feature/FeatureSettingsLink';
import { compressionErrorText } from '../utils/memoryDisplay';
import { useMessages } from '../i18n/messages';
import { FONT_UTILITY } from '../theme/tokens';

const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

/** 压缩失败行：一句人话 + 失败次数（等待重试时注明会自动重试）+ 去检查任务模型配置；原始错误码默认收起。 */
export function CompressionErrorLine({ code, failures, retrying }: { code: string; failures: number; retrying: boolean }) {
  const m = useMessages();
  const words = m.memory.foreground.error;
  const [open, setOpen] = useState(false);
  return (
    <div className="cpm-memory-compress-error" style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 4 }}>
      <Typography.Text type="warning">
        {compressionErrorText(m.memory.compressionErrors, code)}
        {retrying ? words.failuresRetrying(failures) : words.failures(failures)}
      </Typography.Text>
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
        <Link to="/settings?ns=brain">{words.checkModel}</Link>
        <Button type="link" size="small" style={{ padding: 0, height: 'auto', fontSize: 12 }} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? words.hideDetail : words.detail}
        </Button>
      </span>
      {open && <Typography.Text type="secondary" style={mono}>{code}</Typography.Text>}
    </div>
  );
}

function EventTable({ events }: { events: ForegroundMemoryEvent[] }) {
  const words = useMessages().memory.foreground.events;
  return (
    <Table<ForegroundMemoryEvent>
      size="small" rowKey="id" dataSource={events} pagination={false}
      columns={[
        { title: words.columns.event, key: 'event', render: (_, event) => <div>
          <Typography.Text strong>{event.title}</Typography.Text><br />
          <Tag>{words.kinds[event.kind]}</Tag><Tag>{words.statuses[event.status]}</Tag>
          <Typography.Text type="secondary" style={mono}>{event.id}</Typography.Text>
        </div> },
        { title: words.columns.content, key: 'content', render: (_, event) => <div>
          <Typography.Paragraph style={{ whiteSpace: 'pre-wrap', marginBottom: 4 }}>{event.summary}</Typography.Paragraph>
          {event.time && <div>{words.time(event.time)}</div>}
          {event.participants.length > 0 && <div>{words.participants(event.participants.join(words.participantsSeparator))}</div>}
          {event.legacySource && <Typography.Text type="warning">{words.legacyNote}</Typography.Text>}
        </div> },
        { title: words.columns.sources, key: 'sources', render: (_, event) => <div style={mono}>
          {event.sources.map((source, index) => <div key={index}>{words.source(source.recordId, source.start, source.end)}</div>)}
          {event.sources.length === 0 && '—'}
        </div> },
      ]}
    />
  );
}

export function ForegroundMemoryCard({ rows }: { rows: ForegroundMemoryView[] }) {
  const words = useMessages().memory.foreground;
  return (
    <Card size="small" title={words.title} style={{ marginTop: 16 }}
      extra={<FeatureSettingsLink namespace="foreground-memory">{words.settings}</FeatureSettingsLink>}>
      <Typography.Paragraph type="secondary">
        {words.modelLabel}
        <Link to="/settings?ns=brain">{words.modelLink}</Link>
      </Typography.Paragraph>
      <Table<ForegroundMemoryView>
        size="small"
        rowKey="sessionId"
        dataSource={rows}
        pagination={{ pageSize: 5, hideOnSinglePage: true }}
        expandable={{
          rowExpandable: (row) => row.events.length > 0,
          expandedRowRender: (row) => <EventTable events={row.events} />,
        }}
        columns={[
          // 会话号是一个整体的码：不许从中间折行（文案长的语言下表格会把这一列挤到断成两行）
          { title: words.columns.session, dataIndex: 'sessionId', render: (id: string) => <Typography.Text code style={{ whiteSpace: 'nowrap' }}>{id}</Typography.Text> },
          { title: words.columns.status, dataIndex: 'status', render: (status: ForegroundMemoryView['status']) => <Tag>{words.statuses[status]}</Tag> },
          { title: words.columns.version, dataIndex: 'version' },
          { title: words.columns.summary, key: 'summary', render: (_, row: ForegroundMemoryView) => (
            <Typography.Paragraph ellipsis={{ rows: 3, expandable: true, symbol: words.expand }} style={{ marginBottom: 0 }}>
              {row.summaries?.find((item) => item.summary)?.summary || words.noSummary}
            </Typography.Paragraph>
          ) },
          { title: words.columns.events, key: 'events', render: (_, row: ForegroundMemoryView) => (
            <div>
              <div>{row.events.length > 0 ? words.eventCount(row.events.length) : words.noEvents}</div>
              {row.lastError && <CompressionErrorLine code={row.lastError} failures={row.failures} retrying={row.status === 'retrying'} />}
            </div>
          ) },
        ]}
        locale={{ emptyText: words.empty }}
      />
    </Card>
  );
}
