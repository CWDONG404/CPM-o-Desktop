/**
 * 记忆中心页：先看「它记得什么」（长期记忆事件 + L2 混合搜索与列表），再看前台会话记忆的压缩状态（MemoryForegroundCard）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=助手的两层脑子；受众=CPM-o Desktop 开发者；唯一任务=「长期记忆记了什么、有没有超注入预算、
 *   L2 提炼到哪了」。
 * - 签名让位：本页无签名元素，注入 token 预算条是数据读出不是装饰
 *   （超限=真实风险，用状态色+文字标注；预算读配置 memory.l1TokenBudget，只算会注入的条目）。
 * - 反模板自查：无大数字 hero；双栏结构编码真实分层（长期记忆注入语音模型与任务首条消息 / L2 仅任务模型与搜索）。
 * - 术语保留（L2 / FTS / 向量），释义放 tooltip（i18n memory.terms；长期记忆沿用 terms.l1 键）。
 *
 * 数据：GET /api/v1/memory（实况 {events,l2}，L2 带服务端预览）；
 *       GET /api/v1/memory/search?q=（服务端混合检索 FTS5 BM25+向量 KNN+RRF——
 *       L2 走服务端召回；长期记忆最多 200 条，本地过滤）；
 *       GET /api/v1/config/memory（注入 token 预算）。
 * 设置（X2）：页头「设置」开本页抽屉（memory + foreground-memory 两个配置面，?settings= 深链）；页内「调预算」「压缩设置」等链接直接落到对应字段。
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QuestionCircleOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Col, Empty, Input, Row, Space, Table, Tag, Tooltip, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { fetchMemory, searchMemory } from '../api/admin';
import { useConfig } from '../hooks/useConfig';
import { estimateTokens } from '../utils/tokens';
import { l1TokenBudgetOf } from '../utils/memoryDisplay';
import { memoryKindLabel } from '../utils/memoryKinds';
import type { MemoryEventView } from '@cpmo/protocol';
import type { MemoryL2Entry, MemorySearchHitView } from '../types/api';
import { PageHeader } from '../components/PageHeader';
import { FeatureSettingsButton, FeatureSettingsDrawer, useFeatureSettings } from '../components/settings/feature';
import { useMessages } from '../i18n/messages';
import { intlTag, useLocale } from '../i18n/locale';
import { LoadError, PageLoading } from '../components/LoadState';
import { FONT_UTILITY } from '../theme/tokens';
import { ForegroundMemoryCard } from './MemoryForegroundCard';
import { NamespaceHelpModal, TermHint, TokenBudgetBar } from './memoryParts';

const REFRESH_MS = 10_000;
const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

/** 会注入的长期记忆：偏好 / 事实 / 约定（未被取代）+ 未完成待办（与 core memory/events renderLongTermMemory 同口径）。 */
const isInjected = (event: MemoryEventView): boolean =>
  event.status !== 'superseded' && (['preference', 'fact', 'decision'].includes(event.kind) || (event.kind === 'task' && event.status === 'open'));

/** 注入行的 token 估算（标题 + 摘要 + 时间；类别标签与格式符忽略不计）。 */
const eventTokens = (event: MemoryEventView): number => estimateTokens(`${event.title}：${event.summary}${event.time ?? ''}`);

/** L2 行（列表形态 = 台账行；检索形态 = 命中 join 元信息，score 有值）。 */
interface L2Row {
  id: string;
  taskId: string | null;
  kind: string;
  title: string;
  preview: string;
  createdAt: number | null;
  /** RRF 融合分（仅检索形态）。 */
  score?: number;
}

const toL2Row = (entry: MemoryL2Entry): L2Row => ({ ...entry, createdAt: entry.createdAt });

const hitToL2Row = (hit: MemorySearchHitView): L2Row => ({
  id: hit.id,
  taskId: hit.taskId ?? null,
  kind: hit.kind ?? '—',
  title: hit.title,
  preview: hit.preview,
  createdAt: hit.createdAt ?? null,
  score: hit.score,
});

/** 卡片标题 + 释义问号（L1 / L2）。 */
const titleWithHint = (title: string, hint: string, aria: string) => (
  <span>
    {title}
    <Tooltip title={hint}>
      <QuestionCircleOutlined aria-label={aria} style={{ marginInlineStart: 6, fontSize: 12, cursor: 'help' }} />
    </Tooltip>
  </span>
);

export default function MemoryPage() {
  const m = useMessages();
  const words = m.memory;
  const locale = useLocale();
  const page = m.pageSettings.pages.memory;
  const settings = useFeatureSettings('memory');
  const [keyword, setKeyword] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const { data, isLoading, error } = useQuery({
    queryKey: ['memory'],
    queryFn: fetchMemory,
    refetchInterval: REFRESH_MS,
  });
  const kw = keyword.trim();
  // 服务端混合检索（仅 L2；空词不发请求）
  const searchQuery = useQuery({
    queryKey: ['memory-search', kw],
    queryFn: () => searchMemory(kw),
    enabled: kw !== '',
    retry: false,
  });

  const kwLower = kw.toLowerCase();
  // 长期记忆：总览已带全量（≤200 条，新→旧），本地过滤；会注入的排前面
  const events = useMemo(() => {
    const entries = data?.events ?? [];
    const filtered =
      kwLower === '' ? entries : entries.filter((e) => `${e.kind} ${e.title} ${e.summary}`.toLowerCase().includes(kwLower));
    return [...filtered].sort((a, b) => Number(isInjected(b)) - Number(isInjected(a)));
  }, [data, kwLower]);
  // L2：空词 = 台账列表；有词 = 服务端召回（RRF 排序原样保持）
  const l2 = useMemo<L2Row[]>(() => {
    if (kw === '') return (data?.l2 ?? []).map(toL2Row);
    return (searchQuery.data?.hits ?? []).map(hitToL2Row);
  }, [data, kw, searchQuery.data]);
  const searchNotice = searchQuery.data?.notice;

  // 注入 token 预算 = 配置 memory.l1TokenBudget（与 core buildLongTermMemory 截断口径同一个值）
  const memoryConfig = useConfig('memory');
  const l1TokenBudget = l1TokenBudgetOf(memoryConfig.data);

  const l1TokensUsed = useMemo(
    () => (data?.events ?? []).filter(isInjected).reduce((sum, event) => sum + eventTokens(event), 0),
    [data],
  );

  const header = (
    <PageHeader title={m.shell.nav.memory} description={words.description} extra={<FeatureSettingsButton settings={settings} title={page.title} />} />
  );
  const settingsDrawer = <FeatureSettingsDrawer feature="memory" open={settings.open} onClose={settings.close} focus={settings.focus} title={page.title} description={page.description} />;
  if (isLoading) return <PageLoading />;
  // 记忆接口坏了也留着页头与「设置」：记忆参数（命名空间等）只在这里能改
  if (error) {
    return (
      <div>
        {header}
        <LoadError title={words.loadErrorTitle} error={error} />
        {settingsDrawer}
      </div>
    );
  }

  const eventWords = words.foreground.events;
  const l1Columns: ColumnsType<MemoryEventView> = [
    {
      title: words.l1.columns.kind,
      dataIndex: 'kind',
      width: 80,
      render: (v: MemoryEventView['kind']) => <Tag>{eventWords.kinds[v] ?? v}</Tag>,
    },
    {
      title: words.l1.columns.content,
      key: 'content',
      ellipsis: true,
      render: (_, row) => (
        <Tooltip title={row.time !== null ? `${row.summary}（${eventWords.time(row.time)}）` : row.summary}>
          {row.sessionId !== undefined && (
            <Tooltip title={words.l1.conversationHint(row.sessionId)}>
              <Tag bordered={false} style={{ marginInlineEnd: 6 }}>{words.l1.fromConversation}</Tag>
            </Tooltip>
          )}
          <Typography.Text strong={isInjected(row)} type={isInjected(row) ? undefined : 'secondary'}>{row.title}</Typography.Text>
          <Typography.Text type="secondary" style={{ marginInlineStart: 6, fontSize: 12 }}>{row.summary}</Typography.Text>
        </Tooltip>
      ),
    },
    {
      title: words.l1.columns.status,
      dataIndex: 'status',
      width: 96,
      render: (v: MemoryEventView['status']) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{eventWords.statuses[v] ?? v}</Typography.Text>,
    },
    {
      title: words.l1.columns.tokens,
      key: 'tokens',
      width: 80,
      render: (_, row) =>
        isInjected(row)
          ? <span style={mono}>{eventTokens(row)}</span>
          : <Typography.Text type="secondary" style={{ fontSize: 12 }}>{words.l1.notInjected}</Typography.Text>,
    },
  ];

  const l2Columns: ColumnsType<L2Row> = [
    { title: words.l2.columns.title, dataIndex: 'title', ellipsis: true },
    { title: words.l2.columns.kind, dataIndex: 'kind', width: 110, render: (v: string) => <Tag>{memoryKindLabel(words.kinds, v)}</Tag> },
    {
      title: words.l2.columns.task,
      dataIndex: 'taskId',
      width: 130,
      render: (v: string | null) =>
        v !== null ? <span style={mono}>{v}</span> : <Typography.Text type="secondary">—</Typography.Text>,
    },
    { title: words.l2.columns.preview, dataIndex: 'preview', ellipsis: true, render: (v: string) => <Typography.Text type="secondary" style={{ fontSize: 12 }}>{v}</Typography.Text> },
    ...(kw !== ''
      ? [
          {
            title: words.l2.columns.score,
            dataIndex: 'score',
            width: 90,
            align: 'right',
            render: (v?: number) => <span style={mono}>{v !== undefined ? v.toFixed(4) : '—'}</span>,
          } satisfies ColumnsType<L2Row>[number],
        ]
      : []),
    {
      title: words.l2.columns.time,
      dataIndex: 'createdAt',
      width: 100,
      render: (v: number | null) =>
        v !== null ? <span style={mono}>{new Date(v).toLocaleTimeString(intlTag(locale), { hour12: false })}</span> : <Typography.Text type="secondary">—</Typography.Text>,
    },
  ];

  return (
    <div>
      {header}
      <Space size={8} wrap style={{ marginBottom: 12 }}>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.namespace.label}
        </Typography.Text>
        <Tag>{data?.indexHealth?.namespace ?? 'default'}</Tag>
        <Button size="small" type="link" icon={<QuestionCircleOutlined />} onClick={() => setHelpOpen(true)}>
          {words.namespace.help}
        </Button>
        {data?.indexHealth !== undefined && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {words.indexHealth.label}
            <TermHint hint={words.terms.fts}>FTS</TermHint> {data.indexHealth.ftsRows}/{data.indexHealth.l2Total} ·{' '}
            <TermHint hint={words.terms.vector}>{words.indexHealth.vectorTerm}</TermHint> {data.indexHealth.vecRows}/{data.indexHealth.l2Total}
            {data.indexHealth.vectorEnabled ? '' : words.indexHealth.vectorDegraded}
            {data.indexHealth.segmenterEnabled ? '' : words.indexHealth.segmenterUnavailable}
          </Typography.Text>
        )}
      </Space>
      <NamespaceHelpModal open={helpOpen} onClose={() => setHelpOpen(false)} namespace={data?.indexHealth?.namespace ?? 'default'} />
      <Card size="small" style={{ marginBottom: 16 }}>
        <Input.Search
          allowClear
          placeholder={words.search.placeholder}
          style={{ maxWidth: 480 }}
          loading={searchQuery.isFetching}
          onSearch={setKeyword}
          onChange={(event) => {
            if (event.target.value === '') setKeyword('');
          }}
        />
        <Typography.Text type="secondary" style={{ fontSize: 12, marginLeft: 12 }}>
          {kw === '' ? words.search.idleHint : words.search.hits(l2.length)}
        </Typography.Text>
        {searchQuery.error != null && (
          <Alert
            type="info"
            showIcon
            style={{ marginTop: 12 }}
            message={words.search.unavailableTitle}
            description={words.search.unavailableDetail}
          />
        )}
        {searchNotice !== undefined && (
          <Alert type="warning" showIcon style={{ marginTop: 12 }} message={words.search.degraded(searchNotice)} />
        )}
      </Card>

      <Row gutter={[16, 16]}>
        <Col xs={24} xl={10}>
          <Card
            size="small"
            title={titleWithHint(words.l1.title, words.terms.l1, words.hintAria(words.l1.title))}
            extra={
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {words.l1.extra}
              </Typography.Text>
            }
          >
            <div style={{ marginBottom: 12 }}>
              <TokenBudgetBar used={l1TokensUsed} budget={l1TokenBudget} budgetError={memoryConfig.error != null} />
            </div>
            <Table<MemoryEventView>
              rowKey="id"
              size="small"
              columns={l1Columns}
              dataSource={events}
              pagination={{ pageSize: 10, hideOnSinglePage: true }}
              locale={{ emptyText: <Empty description={words.l1.empty} /> }}
            />
          </Card>
        </Col>
        <Col xs={24} xl={14}>
          <Card
            size="small"
            title={titleWithHint(words.l2.title, words.terms.l2, words.hintAria(words.l2.title))}
            extra={
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {words.l2.extra}
              </Typography.Text>
            }
          >
            <Table<L2Row>
              rowKey="id"
              size="small"
              columns={l2Columns}
              dataSource={l2}
              loading={kw !== '' && searchQuery.isLoading}
              pagination={{ pageSize: 10, hideOnSinglePage: true }}
              locale={{
                emptyText: (
                  <Empty
                    description={kw === '' ? words.l2.empty : words.l2.emptyQuery(kw)}
                  />
                ),
              }}
            />
          </Card>
        </Col>
      </Row>

      <ForegroundMemoryCard rows={data?.foreground ?? []} />
      {settingsDrawer}
    </div>
  );
}
