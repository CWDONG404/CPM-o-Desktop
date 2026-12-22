/**
 * 事件列表（自实现窗口化虚拟滚动：固定行高 + overscan，零新依赖）。
 * 列：时间/方向/类型/大小/unit#/committed；未确认行淡红底 + 文字标签
 * （状态色不孤行，规范 §6.2）。跟随实时且贴底时自动黏底。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Tooltip, Typography } from 'antd';
import {
  ACCENT,
  BORDER_SUBTLE,
  FONT_UTILITY,
  STATUS_CRITICAL,
  STATUS_CRITICAL_BG,
  SURFACE_SUBTLE,
  TEXT_SECONDARY,
  accentRgba,
  inkRgba,
} from '../../theme/tokens';
import { formatBytes, formatClock, type TraceEvent } from './traceModel';

const ROW_HEIGHT = 32;
const OVERSCAN = 8;
const GRID_COLUMNS = '104px 64px minmax(200px, 1fr) 88px 60px 104px';
const UNACKED_TOOLTIP = '未确认（无 ACK）';

const cellBase = {
  fontFamily: FONT_UTILITY,
  fontSize: 12,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  textAlign: 'left',
} as const;

export interface TraceEventListProps {
  events: TraceEvent[];
  selectedKey: string | null;
  unackedKeys: Set<string>;
  follow: boolean;
  onSelect: (key: string) => void;
}

export function TraceEventList({ events, selectedKey, unackedKeys, follow, onSelect }: TraceEventListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewHeight, setViewHeight] = useState(320);
  /** 用户是否停在列表底部（贴底才自动跟随滚动，翻历史不打扰）。 */
  const stickBottomRef = useRef(true);

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined) setViewHeight(entry.contentRect.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // 跟随实时：新事件追加且贴底时滚到底（依赖数组引用——环打满后 length 恒为上限）。
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || !follow || !stickBottomRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [events, follow]);

  // 时间轴/键盘选中：选中行不在可视区时滚动居中。
  useEffect(() => {
    const element = scrollRef.current;
    if (element === null || selectedKey === null) return;
    const index = events.findIndex((event) => event.key === selectedKey);
    if (index < 0) return;
    const top = index * ROW_HEIGHT;
    if (top < element.scrollTop || top + ROW_HEIGHT > element.scrollTop + viewHeight) {
      element.scrollTop = Math.max(0, top - viewHeight / 2);
    }
  }, [selectedKey, events, viewHeight]);

  const firstRow = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const visibleCount = Math.ceil(viewHeight / ROW_HEIGHT) + OVERSCAN * 2;
  const visibleRows = useMemo(
    () => events.slice(firstRow, firstRow + visibleCount),
    [events, firstRow, visibleCount],
  );

  const header = (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: GRID_COLUMNS,
        gap: 8,
        padding: '6px 12px',
        borderBottom: `1px solid ${BORDER_SUBTLE}`,
        background: SURFACE_SUBTLE,
        color: TEXT_SECONDARY,
        fontSize: 12,
      }}
    >
      <span>时间</span>
      <span>方向</span>
      <span>类型</span>
      <span style={{ textAlign: 'right' }}>大小</span>
      <span style={{ textAlign: 'right' }}>unit#</span>
      <span>committed</span>
    </div>
  );

  if (events.length === 0) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
        {header}
        <div style={{ flex: 1, display: 'grid', placeItems: 'center', padding: 24 }}>
          <Typography.Text type="secondary">
            没有匹配的事件——放宽筛选，或开着「跟随实时」等语音模型跑起来
          </Typography.Text>
        </div>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {header}
      <div
        ref={scrollRef}
        style={{ flex: 1, minHeight: 0, overflowY: 'auto' }}
        onScroll={(event) => {
          const element = event.currentTarget;
          setScrollTop(element.scrollTop);
          stickBottomRef.current = element.scrollTop + element.clientHeight >= element.scrollHeight - ROW_HEIGHT * 2;
        }}
      >
        <div style={{ height: events.length * ROW_HEIGHT, position: 'relative' }}>
          {visibleRows.map((event, offset) => {
            const index = firstRow + offset;
            const selected = event.key === selectedKey;
            const unacked = event.committed === false || unackedKeys.has(event.key);
            const row = (
              <button
                key={event.key}
                type="button"
                aria-current={selected ? 'true' : undefined}
                onClick={() => onSelect(event.key)}
                style={{
                  position: 'absolute',
                  top: index * ROW_HEIGHT,
                  left: 0,
                  width: '100%',
                  height: ROW_HEIGHT,
                  display: 'grid',
                  gridTemplateColumns: GRID_COLUMNS,
                  gap: 8,
                  alignItems: 'center',
                  padding: '0 12px',
                  border: 'none',
                  borderBottom: `1px solid ${SURFACE_SUBTLE}`,
                  cursor: 'pointer',
                  background: selected ? accentRgba(0.12) : unacked ? STATUS_CRITICAL_BG : 'transparent',
                  boxShadow: selected ? `inset 2px 0 0 ${ACCENT}` : undefined,
                }}
              >
                <span style={{ ...cellBase, color: TEXT_SECONDARY }}>{formatClock(event.createdAt)}</span>
                <span style={{ ...cellBase, color: inkRgba(0.72) }}>
                  {event.direction === 'up' ? '↑ 上行' : '↓ 下行'}
                </span>
                <span style={{ ...cellBase, color: inkRgba(0.88) }}>{event.eventType}</span>
                <span style={{ ...cellBase, textAlign: 'right', color: inkRgba(0.72) }}>
                  {formatBytes(event.sizeBytes)}
                </span>
                <span style={{ ...cellBase, textAlign: 'right', color: TEXT_SECONDARY }}>
                  {event.unitIndex ?? '—'}
                </span>
                <span style={{ ...cellBase, color: unacked ? STATUS_CRITICAL : TEXT_SECONDARY }}>
                  {unacked ? '⚠ 未确认' : event.committed === true ? '已确认' : '—'}
                </span>
              </button>
            );
            return unacked ? (
              <Tooltip key={event.key} title={UNACKED_TOOLTIP} placement="left">
                {row}
              </Tooltip>
            ) : (
              row
            );
          })}
        </div>
      </div>
    </div>
  );
}
