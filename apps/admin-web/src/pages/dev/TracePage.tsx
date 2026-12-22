/**
 * Wire 追踪页（菜单「Wire 追踪」）。
 *
 * Plan（规范 §8 留痕）：题材=模型 WS 线上的 wire 台账，隐喻 DevTools Network；
 * 受众=排障的开发者；唯一任务=看清 up/down 事件序列与 ACK 边界。签名元素=
 * direction×eventType 泳道时间轴（TraceTimeline），其余（筛选条/列表/详情）
 * 一律安静走既有 token。否决过的方向：WS 推流（台账是拉模型，轮询已够）、
 * 表格用 antd Table（5000 行需自实现窗口化）。
 *
 * 数据链：服务端筛选（session/generation/direction）进内存环（≤5000，
 * useWireTrace）；eventType 多选与关键字在环上二次过滤（客户端）。
 */
import { useEffect, useMemo, useState } from 'react';
import { Alert, Button, Input, Select, Space, Spin, Switch, Typography } from 'antd';
import type { WireDirection } from '@cpmo/protocol';
import { TraceDetailPanel } from '../../components/trace/TraceDetailPanel';
import { TraceEventList } from '../../components/trace/TraceEventList';
import { TraceTimeline } from '../../components/trace/TraceTimeline';
import { TRACE_EVENTS_MAX, computeUnackedKeys, type TraceEvent } from '../../components/trace/traceModel';
import { useWireSessions, useWireStats, useWireTrace } from '../../hooks/useWireTrace';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';
import { saveJsonFile } from '../../desktop/download';
import { contentProvenanceIfLabelled } from '../../components/compliance/contentLabel';

const DETAIL_WIDTH = 400;

/**
 * 导出 JSON（桌面客户端里 WKWebView 不支持 blob 下载，saveJsonFile 改由后端落到「下载」）。
 *
 * 隐式来源标识只在承担境内发行合规义务的发行版写；不承担时整个 `metadata` 包层都不加（不写空壳），
 * 导出文件回到原来的裸台账形状。
 */
function downloadJson(filename: string, payload: unknown): void {
  const provenance = contentProvenanceIfLabelled(filename, 'mixed');
  void saveJsonFile(filename, provenance === undefined ? payload : { metadata: { content_provenance: provenance }, events: payload });
}

/** 导出还原成台账行形状（剥掉前端派生字段）。 */
function toExportRow(event: TraceEvent) {
  const { key: _key, payload: _payload, spanStart: _spanStart, spanEnd: _spanEnd, ...record } = event;
  return record;
}

export default function TracePage() {
  const [sessionId, setSessionId] = useState<string | undefined>(undefined);
  const [generation, setGeneration] = useState<number | undefined>(undefined);
  const [direction, setDirection] = useState<WireDirection | undefined>(undefined);
  const [eventTypes, setEventTypes] = useState<string[]>([]);
  const [keyword, setKeyword] = useState('');
  const [follow, setFollow] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const sessions = useWireSessions();
  const stats = useWireStats(sessionId);
  const trace = useWireTrace({ sessionId, generation, direction }, follow);

  // 默认选中最新会话（会话列表新→旧）。
  useEffect(() => {
    if (sessionId !== undefined) return;
    const latest = sessions.data?.[0];
    if (latest !== undefined) setSessionId(latest.sessionId);
  }, [sessionId, sessions.data]);

  // 客户端二次过滤：eventType 多选 + 关键字（匹配类型与摘要化 JSON 全文）。
  const filtered = useMemo(() => {
    const query = keyword.trim().toLowerCase();
    if (eventTypes.length === 0 && query === '') return trace.events;
    const typeSet = new Set(eventTypes);
    return trace.events.filter((event) => {
      if (typeSet.size > 0 && !typeSet.has(event.eventType)) return false;
      if (query !== '' && !event.eventType.toLowerCase().includes(query) && !event.eventJson.toLowerCase().includes(query)) {
        return false;
      }
      return true;
    });
  }, [trace.events, eventTypes, keyword]);

  // 未 ACK 集合：跟随中事件每秒都在变，随之重算即可，无需独立时钟。
  const unackedKeys = useMemo(() => computeUnackedKeys(trace.events, Date.now()), [trace.events]);

  const selected = useMemo(
    () => (selectedKey === null ? null : trace.events.find((event) => event.key === selectedKey) ?? null),
    [selectedKey, trace.events],
  );

  const sessionOptions = useMemo(
    () =>
      (sessions.data ?? []).map((session) => ({
        value: session.sessionId,
        label: `${session.sessionId}（${session.eventCount} 事件 · ↑${session.upCount} ↓${session.downCount}）`,
      })),
    [sessions.data],
  );

  const generationOptions = useMemo(
    () =>
      (stats.data?.byGeneration ?? []).map((entry) => ({
        value: entry.generation,
        label: `gen ${entry.generation}（${entry.eventCount} 事件）`,
      })),
    [stats.data],
  );

  const typeOptions = useMemo(() => {
    const names = new Set<string>(Object.keys(stats.data?.byEventType ?? {}));
    for (const event of trace.events) names.add(event.eventType);
    return [...names].sort().map((name) => ({ value: name, label: name }));
  }, [stats.data, trace.events]);

  const exportFiltered = () => {
    downloadJson(`wire-trace-${sessionId ?? 'unknown'}-${Date.now()}.json`, filtered.map(toExportRow));
  };

  if (sessions.isLoading) return <Spin style={{ display: 'block', margin: '80px auto' }} />;
  if (sessions.error !== null && sessions.error !== undefined) {
    return (
      <Alert
        type="error"
        showIcon
        message="会话列表加载失败"
        description={
          <span>
            通信记录走 /api/v1/wire/*（内部名 wire-ledger）——请确认 admin-server 已随 @cpmo/core 启动，稍后重试。
            <br />
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              详情：{String(sessions.error instanceof Error ? sessions.error.message : sessions.error)}
            </Typography.Text>
          </span>
        }
        action={<Button size="small" onClick={() => void sessions.refetch()}>重试</Button>}
      />
    );
  }

  return (
    <div style={{ height: 'calc(100vh - 112px)', display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 8,
          padding: '8px 12px',
          background: BG_CONTAINER,
          border: `1px solid ${BORDER_SUBTLE}`,
          borderRadius: 8,
        }}
      >
        <Select
          size="small"
          showSearch
          optionFilterProp="label"
          placeholder="选择会话"
          value={sessionId}
          options={sessionOptions}
          style={{ width: 300 }}
          onChange={(value: string) => {
            setSessionId(value);
            setGeneration(undefined);
            setSelectedKey(null);
          }}
          notFoundContent="暂无会话"
        />
        <Select
          size="small"
          allowClear
          placeholder="全部代际"
          value={generation}
          options={generationOptions}
          style={{ width: 150 }}
          onChange={(value: number | undefined) => setGeneration(value)}
        />
        <Select
          size="small"
          value={direction ?? 'all'}
          style={{ width: 100 }}
          options={[
            { value: 'all', label: '全部方向' },
            { value: 'up', label: '↑ 上行' },
            { value: 'down', label: '↓ 下行' },
          ]}
          onChange={(value: string) => setDirection(value === 'all' ? undefined : (value as WireDirection))}
        />
        <Select
          size="small"
          mode="multiple"
          allowClear
          maxTagCount="responsive"
          placeholder="事件类型（可多选）"
          value={eventTypes}
          options={typeOptions}
          style={{ minWidth: 220, maxWidth: 380 }}
          onChange={setEventTypes}
        />
        <Input
          size="small"
          allowClear
          placeholder="关键字（类型 / 载荷全文）"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          style={{ width: 200 }}
        />
        <Space size={6}>
          <Switch size="small" checked={follow} onChange={setFollow} aria-label="跟随实时" />
          <Typography.Text style={{ fontSize: 12 }}>跟随实时</Typography.Text>
        </Space>
        <div style={{ flex: 1 }} />
        <Typography.Text type="secondary" style={{ fontSize: 12, fontFamily: FONT_UTILITY }}>
          {filtered.length}/{trace.events.length} 条 · 环上限 {TRACE_EVENTS_MAX}
        </Typography.Text>
        <Button size="small" onClick={exportFiltered} disabled={filtered.length === 0}>
          导出当前筛选 JSON
        </Button>
        <Button
          size="small"
          onClick={() => {
            trace.clear();
            setSelectedKey(null);
          }}
        >
          清空视图
        </Button>
      </div>

      {trace.error !== undefined && (
        <Alert
          type="error"
          showIcon
          message="事件拉取失败"
          description={trace.error}
          action={<Button size="small" onClick={trace.reload}>重试</Button>}
        />
      )}

      <TraceTimeline events={filtered} selectedKey={selectedKey} unackedKeys={unackedKeys} onSelect={setSelectedKey} />

      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          background: BG_CONTAINER,
          border: `1px solid ${BORDER_SUBTLE}`,
          borderRadius: 8,
          overflow: 'hidden',
        }}
      >
        <div style={{ flex: 1, minWidth: 0 }}>
          {trace.loading && trace.events.length === 0 ? (
            <Spin style={{ display: 'block', margin: '48px auto' }} />
          ) : (
            <TraceEventList
              events={filtered}
              selectedKey={selectedKey}
              unackedKeys={unackedKeys}
              follow={follow}
              onSelect={setSelectedKey}
            />
          )}
        </div>
        <div style={{ width: DETAIL_WIDTH, flexShrink: 0, borderLeft: `1px solid ${BORDER_SUBTLE}`, overflow: 'auto' }}>
          <TraceDetailPanel event={selected} unacked={selected !== null && unackedKeys.has(selected.key)} />
        </div>
      </div>
    </div>
  );
}
