/**
 * 会话管理页（architecture.md §11）。
 *
 * 设计留痕（UI 规范 §8）：
 * - 主题=会话观测台；受众=CPM-o Desktop 开发者；唯一任务=「每个会话现在处于什么状态、
 *   点开能回放它经历了什么」。
 * - 签名让位：本页无签名元素（签名在工作台 unit 时间轴），全部短事实表格+抽屉，
 *   安静克制。状态徽章复用共享 ToolCallBadge，不另造色义。
 * - 反模板自查：无大数字 hero、无米白+陶土；表格列全是短事实（id/模式/状态/次数/ms）。
 *
 * 数据源：/api/v1/sessions 与 /api/v1/sessions/:id（真表：sessions + units/
 * tool_call_log/bus_messages 聚合，core 经 InteractionBridgeGateway 注入）。
 */
import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Descriptions, Drawer, Empty, Switch, Table, Tabs, Tag, Timeline, Tooltip, Typography, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import type { SessionDetailPayload, SessionListItem, UtteranceItem } from '@cpmo/protocol';
import { fetchSessionDetail, fetchSessionUtterances, fetchSessions, recordingUrl, sessionExportUrl, setSessionPinned } from '../../api/sessions';
import { pushSession, useSessionPushAvailable, useSessionPushWords } from '../../ext/session-push';
import { useConfig } from '../../hooks/useConfig';
import { IdText } from '../../components/IdText';
import { AudioPlayBar } from '../../components/AudioPlayBar';
import { ToolCallBadge, type ToolCallStatus } from '../../components/ToolCallBadge';
import { PageHeader } from '../../components/PageHeader';
import { SectionCard } from '../../components/SectionCard';
import { LoadError } from '../../components/LoadState';
import { ACCENT_SOFT_BG, FONT_UTILITY, RADIUS_BASE, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';
import { mergeUtterances, playableParts, type MergedUtterance } from '../../store/utteranceMerge';

// ─── 类型与请求：统一走 api/sessions.ts（与用户端侧栏 / 回放页同一份，@cpmo/protocol 契约） ─────

type SessionRow = SessionListItem;
type SessionDetail = SessionDetailPayload;
type Utterance = UtteranceItem;
type SessionToolCall = SessionDetailPayload['toolCalls'][number];
type SessionMessage = SessionDetailPayload['messages'][number];

/** 详情 404/未接线时回 null，页面优雅降级。 */
const fetchSessionDetailOrNull = (id: string): Promise<SessionDetail | null> => fetchSessionDetail(id).catch(() => null);
const fetchUtterancesOrEmpty = (id: string): Promise<Utterance[]> => fetchSessionUtterances(id).catch((): Utterance[] => []);

// ─── 对话 tab（用户/助手气泡：文字 + 播放条 + 时长 + 来源徽标；同一回合的助手段显示时并成一个气泡、连播） ─────

const TEXT_SOURCE_LABELS: Record<Utterance['textSource'], string> = {
  model: '模型转写',
  asr: 'ASR 转写',
  none: '无文字',
};

const formatDuration = (ms: number): string => (ms >= 1_000 ? `${(ms / 1_000).toFixed(1)} s` : `${ms} ms`);

function ConversationBubble({ utterance }: { utterance: MergedUtterance<Utterance> }) {
  const isUser = utterance.role === 'user';
  const playlist = playableParts(utterance).map((part) => ({ src: recordingUrl(part.id), durationMs: part.durationMs }));
  return (
    <div style={{ display: 'flex', justifyContent: isUser ? 'flex-end' : 'flex-start' }}>
      <div
        style={{
          maxWidth: '82%',
          background: isUser ? ACCENT_SOFT_BG : SURFACE_SUBTLE,
          borderRadius: RADIUS_BASE,
          padding: '8px 12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
          <Typography.Text strong style={{ fontSize: 12 }}>
            {isUser ? '用户' : '助手'}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ ...mono, fontSize: 11 }}>
            {new Date(utterance.startedAt).toLocaleTimeString()}
          </Typography.Text>
          <Typography.Text type="secondary" style={{ ...mono, fontSize: 11 }}>
            {formatDuration(utterance.durationMs)}
          </Typography.Text>
          <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }}>
            {TEXT_SOURCE_LABELS[utterance.textSource] ?? utterance.textSource}
          </Tag>
          {utterance.parts.length > 1 && (
            <Tooltip title="同一回合的录音段（旧版本按 slot_eos 一拍一段落库），显示时并成一个气泡；播放按顺序连播">
              <Typography.Text type="secondary" style={{ ...mono, fontSize: 11 }}>
                {utterance.parts.length} 段
              </Typography.Text>
            </Tooltip>
          )}
        </div>
        {utterance.text !== '' ? (
          <Typography.Paragraph style={{ marginBottom: utterance.hasAudio ? 6 : 0, whiteSpace: 'pre-wrap' }}>
            {utterance.text}
          </Typography.Paragraph>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12, display: 'block', marginBottom: utterance.hasAudio ? 6 : 0 }}>
            （无文字——开启「语音转写」配置后新语音段自动回填）
          </Typography.Text>
        )}
        {utterance.hasAudio ? (
          // 自绘播放条（按需加载语义保留：首播才建 Audio；点轨道即跳播）
          <AudioPlayBar src={recordingUrl(utterance.id)} playlist={playlist} durationMs={utterance.durationMs} width={280} />
        ) : null}
      </div>
    </div>
  );
}

function ConversationTab({ utterances, loading }: { utterances: Utterance[]; loading: boolean }) {
  const items = useMemo(() => mergeUtterances(utterances), [utterances]);
  if (items.length === 0) {
    return (
      <Empty
        description={
          loading
            ? '加载中…'
            : '本会话还没有录音段——core 链路模式下：用户说话（能量 VAD 分段）与助手口播（spoken turn 聚合）会自动落库到这里'
        }
      />
    );
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {items.map((utterance) => (
        <ConversationBubble key={utterance.id} utterance={utterance} />
      ))}
      <Typography.Text type="secondary" style={{ fontSize: 11, color: TEXT_SECONDARY }}>
        音频：用户段 16 kHz / 助手段 24 kHz WAV；总量超限时最旧会话自动清理（recording.maxTotalMb）
      </Typography.Text>
    </div>
  );
}

// ─── 页面 ────────────────────────────────────────────────────

const DETAIL_REFRESH_MS = 3_000;
const mono = { fontFamily: FONT_UTILITY, fontSize: 12 } as const;

/** 会话时长短格式：<10s 精确到 0.1s，<10min 到秒，其余到分。 */
function formatSessionDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 600_000) return `${Math.round(ms / 1000)}s`;
  return `${Math.round(ms / 60_000)}min`;
}

export default function SessionsPage() {
  const [selected, setSelected] = useState<string | null>(null);
  const queryClient = useQueryClient();

  const sessionsQuery = useQuery({ queryKey: ['sessions'], queryFn: () => fetchSessions() });
  // 保留开关（PUT /sessions/:id/pin）：成功后刷新列表与选中详情
  const pinMutation = useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) => setSessionPinned(id, pinned),
    onSuccess: (data) => {
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['session-detail'] });
      void message.success(data.pinned ? '已保留：该会话豁免台账与录音的自动清理' : '已取消保留：恢复参与自动清理');
    },
    onError: (error) => {
      void message.error(`保留开关保存失败：${error instanceof Error ? error.message : String(error)}`);
    },
  });
  // 推送到外部库：装了推送目标且它说现在能推才显示按钮（没有目标 = 公开发行的缺省形态 → 整列按钮不出）
  const pushEnabled = useSessionPushAvailable();
  const pushWords = useSessionPushWords();
  const pushMutation = useMutation({
    mutationFn: (id: string) => pushSession(id),
    onSuccess: (data) => {
      // 文案由目标自带（done / pending 两句都带着自己的服务名）
      void message.success(data.status === 'done' ? (pushWords?.done(data.url ?? '') ?? '') : (pushWords?.pending(data.detail ?? '') ?? ''), 6);
    },
    onError: (error) => {
      // 服务端 msg 即指路文案（未配置/鉴权失败/端点不可达/格式被拒各自指路）
      const detail = error instanceof Error ? error.message : String(error);
      void message.error(pushWords?.failed(detail) ?? detail, 8);
    },
  });
  // 选中会话 3s 轮询（观测活跃会话的状态推进）
  const detailQuery = useQuery({
    queryKey: ['session-detail', selected],
    queryFn: () => fetchSessionDetailOrNull(selected as string),
    enabled: selected !== null,
    refetchInterval: selected !== null ? DETAIL_REFRESH_MS : false,
  });
  const detail = detailQuery.data ?? null;
  // 对话 tab 数据源（选中会话同频 3s 轮询：观测录音段与 ASR 回填推进）
  const utterancesQuery = useQuery({
    queryKey: ['session-utterances', selected],
    queryFn: () => fetchUtterancesOrEmpty(selected as string),
    enabled: selected !== null,
    refetchInterval: selected !== null ? DETAIL_REFRESH_MS : false,
  });

  // 最近活动时刻（事件时间线的最大 ts）：会话时长/活跃度的短事实来源
  const lastActivityAt = detail !== null && detail.events.length > 0 ? Math.max(...detail.events.map((event) => event.ts)) : null;

  const columns: ColumnsType<SessionRow> = [
    {
      title: '会话 ID',
      dataIndex: 'sessionId',
      width: 170,
      render: (v: string, row) => (
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <IdText value={v} head={12} />
          {row.pinned && (
            <Tooltip title="已保留：豁免 wire 台账与录音的环形清理">
              <Tag style={{ marginInlineEnd: 0, fontSize: 11, lineHeight: '18px' }} color="gold">
                保留
              </Tag>
            </Tooltip>
          )}
        </span>
      ),
    },
    {
      title: '开始时间',
      dataIndex: 'startedAt',
      width: 100,
      responsive: ['md'],
      render: (v: number) => (
        <Tooltip title={new Date(v).toLocaleString()}>
          <span style={mono}>{new Date(v).toLocaleTimeString()}</span>
        </Tooltip>
      ),
    },
    {
      title: '结束时间',
      dataIndex: 'endedAt',
      width: 100,
      responsive: ['lg'],
      render: (v: number | undefined) =>
        v !== undefined ? (
          <Tooltip title={new Date(v).toLocaleString()}>
            <span style={mono}>{new Date(v).toLocaleTimeString()}</span>
          </Tooltip>
        ) : (
          <Typography.Text type="secondary">进行中</Typography.Text>
        ),
    },
    {
      title: '时长',
      dataIndex: 'durationMs',
      width: 90,
      render: (v: number, row) => (
        <Tooltip title={row.endedAt !== undefined ? `${v} ms` : `进行中，已 ${v} ms（查询时刻快照）`}>
          <span style={mono}>{formatSessionDuration(v)}</span>
        </Tooltip>
      ),
    },
    {
      title: '状态',
      dataIndex: 'status',
      width: 80,
      render: (v: string) => (v === 'active' ? <Tag color="green">进行中</Tag> : <Tag>{v === 'closed' ? '已结束' : v}</Tag>),
    },
    {
      title: '模式',
      dataIndex: 'inputMode',
      width: 90,
      render: (v: SessionRow['inputMode']) => <Tag>{v === 'duplex' ? '双工' : '按压'}</Tag>,
    },
    { title: '模型状态', dataIndex: 'modelState', width: 110, responsive: ['md'], render: (v: string) => <Tag color="blue">{v}</Tag> },
    {
      title: 'unit 数',
      dataIndex: 'unitCount',
      width: 80,
      responsive: ['xl'],
      render: (v: number) => (
        <Tooltip title="双工时钟节拍数（units 表）">
          <span style={mono}>{v}</span>
        </Tooltip>
      ),
    },
    {
      title: '语音段',
      dataIndex: 'utteranceCount',
      width: 80,
      responsive: ['xl'],
      render: (v: number) => (
        <Tooltip title="utterance 数：语音分段条数（utterances 表）">
          <span style={mono}>{v}</span>
        </Tooltip>
      ),
    },
    { title: '工具次数', dataIndex: 'toolCallCount', width: 90 },
    {
      title: '首响',
      dataIndex: 'firstReplyMs',
      width: 100,
      render: (v: number) => <span style={mono}>{v} ms</span>,
    },
    {
      title: '分发路径',
      dataIndex: 'forkPath',
      width: 90,
      responsive: ['lg'],
      render: (v: string) => (
        <Tooltip title="数据分发树位置 · 内部名 fork path">
          <span style={mono}>{v}</span>
        </Tooltip>
      ),
    },
    {
      title: '保留',
      key: 'pinned',
      width: 70,
      render: (_, row) => (
        <Tooltip title="保留：豁免 wire 台账与录音的环形清理（不占清理名额）">
          <Switch
            size="small"
            checked={row.pinned}
            loading={pinMutation.isPending && pinMutation.variables?.id === row.sessionId}
            aria-label={`保留会话 ${row.sessionId}`}
            onChange={(checked) => pinMutation.mutate({ id: row.sessionId, pinned: checked })}
          />
        </Tooltip>
      ),
    },
    {
      title: '操作',
      key: 'actions',
      width: pushEnabled ? 230 : 150,
      render: (_, row) => (
        <span style={{ display: 'inline-flex', gap: 6 }}>
          <Button size="small" onClick={() => setSelected(row.sessionId)}>
            详情
          </Button>
          <Tooltip title="导出 zip：manifest.json（会话包形状）+ 全部录音 WAV">
            <Button size="small" href={sessionExportUrl(row.sessionId)}>
              导出
            </Button>
          </Tooltip>
          {pushEnabled && pushWords !== undefined && (
            <Tooltip title="推送到外部对话库（import job；凭据即身份，落在配置的 token 所属用户名下）">
              <Button
                size="small"
                loading={pushMutation.isPending && pushMutation.variables === row.sessionId}
                onClick={() => pushMutation.mutate(row.sessionId)}
              >
                {pushWords.action}
              </Button>
            </Tooltip>
          )}
        </span>
      ),
    },
  ];

  const toolColumns: ColumnsType<SessionToolCall> = [
    { title: '工具', dataIndex: 'toolName', render: (v: string) => <span style={mono}>{v}</span> },
    {
      title: '状态',
      key: 'status',
      width: 160,
      render: (_, row) => <ToolCallBadge status={row.status as ToolCallStatus} {...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {})} />,
    },
    { title: '结果', dataIndex: 'result', ellipsis: true },
  ];

  const msgColumns: ColumnsType<SessionMessage> = [
    { title: '序号', dataIndex: 'seq', width: 70 },
    { title: '角色', dataIndex: 'role', width: 100, render: (v: string) => <Tag>{v}</Tag> },
    { title: '模态', dataIndex: 'modality', width: 110 },
    { title: '内容', dataIndex: 'content', ellipsis: true },
  ];

  return (
    <div>
      <PageHeader title="会话" description="会话观测台：每个会话的状态短事实，点详情回放它经历了什么" />
      <SectionCard title="会话列表" hint="选中会话每 3 秒刷新详情">
        {sessionsQuery.error != null ? (
          <LoadError
            title="会话列表"
            hint="会话列表走 /api/v1/sessions——请确认 admin-server 已随 @cpmo/core（interaction-bridge）启动，稍后重试。"
            error={sessionsQuery.error}
            onRetry={() => void sessionsQuery.refetch()}
          />
        ) : (
          <Table<SessionRow>
            rowKey="sessionId"
            loading={sessionsQuery.isLoading}
            columns={columns}
            dataSource={sessionsQuery.data}
            pagination={false}
            scroll={{ x: 1220 }}
            locale={{ emptyText: <Empty description="还没有会话——到工作台点「连接助手」开一个" /> }}
          />
        )}
      </SectionCard>

      <Drawer title="会话详情" width={720} open={selected !== null} onClose={() => setSelected(null)}>
        {detail !== null ? (
          <>
            <Descriptions size="small" column={2} bordered style={{ marginBottom: 16 }}>
              <Descriptions.Item label="会话 ID" span={2}>
                <IdText value={detail.session.sessionId} />
              </Descriptions.Item>
              <Descriptions.Item label="状态">
                {detail.session.status === 'active' ? <Tag color="green">进行中</Tag> : <Tag>{detail.session.status === 'closed' ? '已结束' : detail.session.status}</Tag>}
                {detail.session.pinned && (
                  <Tooltip title="已保留：豁免 wire 台账与录音的环形清理">
                    <Tag color="gold">保留</Tag>
                  </Tooltip>
                )}
              </Descriptions.Item>
              <Descriptions.Item label="分发路径">
                <Tooltip title="数据分发树位置 · 内部名 fork path">
                  <span style={mono}>{detail.session.forkPath}</span>
                </Tooltip>
              </Descriptions.Item>
              <Descriptions.Item label="模式">{detail.session.inputMode === 'duplex' ? '双工' : '按压'}</Descriptions.Item>
              <Descriptions.Item label="模型状态">{detail.session.modelState}</Descriptions.Item>
              <Descriptions.Item label="首响延迟">
                <span style={mono}>{detail.session.firstReplyMs} ms</span>
              </Descriptions.Item>
              <Descriptions.Item label="开始时间">
                <span style={mono}>{new Date(detail.session.startedAt).toLocaleString()}</span>
              </Descriptions.Item>
              <Descriptions.Item label="最近活动 / 时长">
                <span style={mono}>
                  {lastActivityAt !== null
                    ? `${new Date(lastActivityAt).toLocaleTimeString()} · ${formatDuration(Math.max(lastActivityAt - detail.session.startedAt, 0))}`
                    : '—'}
                </span>
              </Descriptions.Item>
              <Descriptions.Item label="事件 / 工具 / 消息 / 录音段">
                <span style={mono}>
                  {detail.events.length} / {detail.toolCalls.length} / {detail.messages.length} / {utterancesQuery.data?.length ?? 0}
                </span>
              </Descriptions.Item>
            </Descriptions>
            <Tabs
              items={[
                {
                  key: 'timeline',
                  label: '事件时间线',
                  children: (
                    <Timeline
                      items={detail.events.map((event) => ({
                        children: (
                          <>
                            <Typography.Text strong>{event.stage}</Typography.Text>{' '}
                            <Typography.Text type="secondary">{event.payload}</Typography.Text>
                            <div>
                              <Typography.Text type="secondary" style={{ ...mono, fontSize: 11 }}>
                                {new Date(event.ts).toLocaleTimeString()}
                              </Typography.Text>
                            </div>
                          </>
                        ),
                      }))}
                    />
                  ),
                },
                {
                  key: 'tools',
                  label: '工具调用',
                  children: (
                    <Table<SessionToolCall>
                      rowKey="id"
                      size="small"
                      columns={toolColumns}
                      dataSource={detail.toolCalls}
                      pagination={false}
                    />
                  ),
                },
                {
                  key: 'conversation',
                  label: '对话',
                  children: (
                    <ConversationTab
                      utterances={utterancesQuery.data ?? []}
                      loading={utterancesQuery.isLoading}
                    />
                  ),
                },
                {
                  key: 'messages',
                  label: '消息记录',
                  children: (
                    <Table<SessionMessage>
                      rowKey="id"
                      size="small"
                      columns={msgColumns}
                      dataSource={detail.messages}
                      pagination={false}
                    />
                  ),
                },
              ]}
            />
          </>
        ) : (
          <Empty description={detailQuery.isLoading ? '加载中…' : '会话数据不存在或已过期'} />
        )}
      </Drawer>
    </div>
  );
}
