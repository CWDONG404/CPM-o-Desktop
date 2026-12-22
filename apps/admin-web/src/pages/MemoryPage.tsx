/**
 *
 * 设计留痕（UI 规范 §8）：
 *   L2 提炼到哪了」。
 *
 *       GET /api/v1/memory/search?q=（服务端混合检索 FTS5 BM25+向量 KNN+RRF——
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
    const filtered =
  }, [data, kwLower]);
  // L2：空词 = 台账列表；有词 = 服务端召回（RRF 排序原样保持）
  const l2 = useMemo<L2Row[]>(() => {
    if (kw === '') return (data?.l2 ?? []).map(toL2Row);
    return (searchQuery.data?.hits ?? []).map(hitToL2Row);
  }, [data, kw, searchQuery.data]);
  const searchNotice = searchQuery.data?.notice;

  const memoryConfig = useConfig('memory');
  const l1TokenBudget = l1TokenBudgetOf(memoryConfig.data);

  const l1TokensUsed = useMemo(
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

    {
      title: words.l1.columns.kind,
      dataIndex: 'kind',
    },
    {
      title: words.l1.columns.tokens,
      key: 'tokens',
      width: 80,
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
              size="small"
              columns={l1Columns}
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
