/**
 * 消息总线页（运行分组）：AgentBus 注册中心可视化。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=消息从谁流向谁；受众=CPM-o Desktop 开发者/链路排障者；
 *   唯一任务=「一眼看清每个 topic 谁在发布、谁在订阅，以及某个节点收发哪些消息」。
 * - 上半 topic 注册表（发布者/订阅者徽标、速率、累计、最近消息摘要）；
 *   下半节点视角（选插件 → 它订阅的 topics / 它发布的 topics 两列）。
 * - 与拓扑页互链：点节点徽标跳 /settings?page=topology&node=<moduleId>（设置 › 诊断 › 链路拓扑）并高亮该模块。
 * - 数据全内存自省（GET /api/v1/bus/registry，10s 轮询），不落库、无写操作。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SendOutlined, TeamOutlined } from '@ant-design/icons';
import { Col, Empty, List, Row, Select, Table, Tag, Tooltip, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { fetchBusRegistry } from '../../api/admin';
import type { BusPublisherInfo, BusSubscriberInfo, BusTopicRegistryEntry } from '../../types/api';
import { PageHeader } from '../../components/PageHeader';
import { SectionCard } from '../../components/SectionCard';
import { LoadError, PageLoading } from '../../components/LoadState';
import { ACCENT, FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';

const REFRESH_MS = 10_000;

/** 总线节点名 → 拓扑 moduleId（徽标点击跳拓扑页高亮用；未列出的节点不带跳转）。 */
const NODE_TO_MODULE: Record<string, string> = {
  brain: 'brain',
  'rule-gate': 'rule-gate',
  perception: 'perception',
  cron: 'cron',
  toolflow: 'toolflow',
  executor: 'executor',
  'agent-runner': 'agent-runner',
  'sub-agent': 'agent-runner',
  'interaction-bridge': 'interaction',
  'trace-log': 'developer',
  'bus-audit': 'sqlite',
};

/** 节点徽标：可跳拓扑的带强调色和 Tooltip；发布者徽标附累计计数。 */
function NodeBadge({ name, count, wildcard }: { name: string; count?: number; wildcard?: boolean }) {
  const navigate = useNavigate();
  const moduleId = NODE_TO_MODULE[name];
  const label = `${name}${count !== undefined ? ` ×${count}` : ''}${wildcard === true ? ' (*)' : ''}`;
  if (moduleId === undefined) {
    return (
      <Tag style={{ fontFamily: FONT_UTILITY, fontSize: 12, ...(wildcard === true ? { borderStyle: 'dashed' } : {}) }}>
        {label}
      </Tag>
    );
  }
  return (
    <Tooltip title={wildcard === true ? '经 * 通配订阅覆盖本 topic；点击在拓扑图中查看该模块' : '点击在拓扑图中查看该模块'}>
      <Tag
        onClick={() => void navigate(`/settings?page=topology&node=${encodeURIComponent(moduleId)}`)}
        style={{
          fontFamily: FONT_UTILITY,
          fontSize: 12,
          cursor: 'pointer',
          color: ACCENT,
          ...(wildcard === true ? { borderStyle: 'dashed' } : {}),
        }}
      >
        {label}
      </Tag>
    </Tooltip>
  );
}

/** topic 最近一条消息（跨发布者取 lastAt 最大者）。 */
function latestOf(entry: BusTopicRegistryEntry): BusPublisherInfo | undefined {
  return entry.publishers.reduce<BusPublisherInfo | undefined>(
    (latest, pub) => (latest === undefined || pub.lastAt > latest.lastAt ? pub : latest),
    undefined,
  );
}

// ─── 页面 ────────────────────────────────────────────────────

export default function BusPage() {
  const query = useQuery({ queryKey: ['bus-registry'], queryFn: fetchBusRegistry, refetchInterval: REFRESH_MS, retry: false });
  const [selectedNode, setSelectedNode] = useState<string | undefined>(undefined);

  const topics = useMemo(() => query.data?.topics ?? [], [query.data]);

  /** 全部节点名（发布方 ∪ 订阅方），节点视角 Select 选项。 */
  const nodeNames = useMemo(() => {
    const names = new Set<string>();
    for (const entry of topics) {
      for (const pub of entry.publishers) names.add(pub.name);
      for (const sub of entry.subscribers) names.add(sub.name);
    }
    return [...names].sort();
  }, [topics]);

  /** 节点视角两列：它订阅的 / 它发布的。 */
  const nodeView = useMemo(() => {
    if (selectedNode === undefined) return undefined;
    const subscribes: Array<{ topic: string; wildcard: boolean }> = [];
    const publishes: Array<{ topic: string; count: number; lastSummary: string }> = [];
    for (const entry of topics) {
      // 订阅列以直订为准（'*' 徽标本身已表达"订阅全部"，摊派行不重复列）
      const direct = entry.subscribers.find((sub) => sub.name === selectedNode && sub.wildcard !== true);
      if (direct !== undefined) subscribes.push({ topic: entry.topic, wildcard: entry.topic === '*' });
      const pub = entry.publishers.find((item) => item.name === selectedNode);
      if (pub !== undefined) publishes.push({ topic: entry.topic, count: pub.count, lastSummary: pub.lastSummary });
    }
    return { subscribes, publishes };
  }, [topics, selectedNode]);

  if (query.isLoading) return <PageLoading />;
  if (query.error) {
    return (
      <LoadError
        title="消息总线注册表"
        hint="注册表数据来自 core AgentBus 自省——请确认 admin-server 已随 @cpmo/core 启动，稍后重试。"
        error={query.error}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const columns = [
    {
      title: 'topic',
      dataIndex: 'topic',
      key: 'topic',
      width: 220,
      render: (topic: string) => (
        <code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{topic === '*' ? '*（通配全部）' : topic}</code>
      ),
    },
    {
      title: '发布者',
      key: 'publishers',
      render: (_: unknown, entry: BusTopicRegistryEntry) =>
        entry.publishers.length > 0 ? (
          <span>
            {entry.publishers.map((pub) => (
              <NodeBadge key={pub.name} name={pub.name} count={pub.count} />
            ))}
          </span>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            （暂无发布）
          </Typography.Text>
        ),
    },
    {
      title: '订阅者',
      key: 'subscribers',
      render: (_: unknown, entry: BusTopicRegistryEntry) =>
        entry.subscribers.length > 0 ? (
          <span>
            {entry.subscribers.map((sub, index) => (
              <NodeBadge key={`${sub.name}-${index}`} name={sub.name} wildcard={sub.wildcard} />
            ))}
          </span>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            （无人订阅）
          </Typography.Text>
        ),
    },
    {
      title: '速率 /min',
      dataIndex: 'ratePerMin',
      key: 'ratePerMin',
      width: 90,
      align: 'right' as const,
      render: (rate: number) => <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{rate}</span>,
    },
    {
      title: '累计',
      dataIndex: 'totalCount',
      key: 'totalCount',
      width: 80,
      align: 'right' as const,
      render: (total: number) => <span style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{total}</span>,
    },
    {
      title: '最近消息',
      key: 'last',
      render: (_: unknown, entry: BusTopicRegistryEntry) => {
        const latest = latestOf(entry);
        if (latest === undefined) return null;
        return (
          <Tooltip title={new Date(latest.lastAt).toLocaleString()}>
            <Typography.Text ellipsis style={{ fontSize: 12, color: TEXT_SECONDARY, maxWidth: 260, display: 'inline-block' }}>
              {latest.lastSummary}
            </Typography.Text>
          </Tooltip>
        );
      },
    },
  ];

  return (
    <div>
      <PageHeader
        title="消息总线"
        description="AgentBus 注册中心：每个 topic 谁在发布、谁在订阅——消息从谁流向谁；点节点徽标跳拓扑图"
      />
      <SectionCard
        title="topic 注册表"
        hint={`快照 ${query.data !== undefined ? new Date(query.data.generatedAt).toLocaleTimeString() : ''} · ${REFRESH_MS / 1000}s 轮询 · 内存自省不落库`}
        style={{ marginBottom: 16 }}
      >
        {topics.length > 0 ? (
          <Table<BusTopicRegistryEntry>
            rowKey="topic"
            size="small"
            columns={columns}
            dataSource={topics}
            pagination={false}
          />
        ) : (
          <Empty description="总线上还没有任何订阅或发布（core 启动后各插件会自动具名注册）" />
        )}
      </SectionCard>
      <SectionCard
        title="节点视角"
        hint="选一个节点，看它订阅什么、发布什么"
        actions={
          <Select
            size="small"
            style={{ width: 220 }}
            placeholder="选择节点（插件/服务）"
            allowClear
            value={selectedNode}
            onChange={(value: string | undefined) => setSelectedNode(value)}
            options={nodeNames.map((name) => ({ value: name, label: name }))}
          />
        }
      >
        {nodeView === undefined ? (
          <Empty description="先在右上角选择一个节点" />
        ) : (
          <Row gutter={24}>
            <Col span={12}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                <TeamOutlined style={{ marginRight: 6 }} />
                它订阅的 topics（{nodeView.subscribes.length}）
              </Typography.Text>
              <List
                size="small"
                dataSource={nodeView.subscribes}
                locale={{ emptyText: '不订阅任何 topic' }}
                renderItem={(item) => (
                  <List.Item>
                    <code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>
                      {item.topic === '*' ? '*（通配：收全部消息）' : item.topic}
                    </code>
                  </List.Item>
                )}
              />
            </Col>
            <Col span={12}>
              <Typography.Text strong style={{ fontSize: 13 }}>
                <SendOutlined style={{ marginRight: 6 }} />
                它发布的 topics（{nodeView.publishes.length}）
              </Typography.Text>
              <List
                size="small"
                dataSource={nodeView.publishes}
                locale={{ emptyText: '没有发布记录' }}
                renderItem={(item) => (
                  <List.Item style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                    <code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{item.topic}</code>
                    <Typography.Text type="secondary" ellipsis style={{ fontSize: 12, maxWidth: 260 }}>
                      ×{item.count} · {item.lastSummary}
                    </Typography.Text>
                  </List.Item>
                )}
              />
            </Col>
          </Row>
        )}
      </SectionCard>
    </div>
  );
}
