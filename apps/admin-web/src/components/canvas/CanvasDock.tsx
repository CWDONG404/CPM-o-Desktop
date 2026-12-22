/**
 * 画布区（对话页右栏「画布」tab）：只放本会话的画布实例——最新一张内联小预览（点标题栏放大使用）+ 其余列表行（点击放大）。
 * 一次会话多画布：列表按创建序倒排，行内给类型 / 时间 / 状态；★ 收藏当前画布为模板（语音说「帮我收藏」则由后台
 * favorite_canvas 工具代办，两条路同一张表）。收藏的模板不在这里列：底部一行「管理」直达「画布」页（模板库）。
 * 文案走 chat.canvasDock。
 */
import React from 'react';
import { Link } from 'react-router-dom';
import { Button, Tooltip, Typography } from 'antd';
import { AppstoreOutlined, BarChartOutlined, CheckSquareOutlined, ExpandAltOutlined, LineChartOutlined, PieChartOutlined, StarFilled, StarOutlined } from '@ant-design/icons';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { canvasSource, sessionCanvases, useCanvases, type CanvasSpec } from '../../store/canvases';
import { useMessages } from '../../i18n/messages';
import { CanvasRenderer, canvasKindLabel } from './CanvasRenderer';

function iconOf(canvas: CanvasSpec): React.ReactNode {
  const source = canvasSource(canvas);
  if (source.kind === 'custom') return <AppstoreOutlined />;
  switch (source.preset) {
    case 'selection':
      return <CheckSquareOutlined />;
    case 'pie':
      return <PieChartOutlined />;
    case 'line':
      return <LineChartOutlined />;
    default:
      return <BarChartOutlined />;
  }
}

const clock = (ts: number): string => new Date(ts).toTimeString().slice(0, 5);

/** 窄栏列表每页条数。 */
const PAGE_SIZE = 6;

/** 迷你翻页（小箭头 + N/M；一页装得下就不出现）。 */
function MiniPager({ page, totalPages, onChange }: { page: number; totalPages: number; onChange(next: number): void }) {
  const words = useMessages().chat.canvasDock;
  if (totalPages <= 1) return null;
  const arrow = (label: string, target: number, disabled: boolean, aria: string) => (
    <button
      type="button"
      aria-label={aria}
      disabled={disabled}
      onClick={() => onChange(target)}
      style={{ border: 0, background: 'transparent', cursor: disabled ? 'default' : 'pointer', color: disabled ? BORDER_SUBTLE : TEXT_SECONDARY, padding: '0 3px', fontSize: 13, lineHeight: 1 }}
    >
      {label}
    </button>
  );
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 2, flex: 'none' }}>
      {arrow('‹', page - 1, page <= 1, words.prevPage)}
      <span style={{ fontSize: 10.5, color: TEXT_SECONDARY, fontFamily: FONT_UTILITY }}>
        {page}/{totalPages}
      </span>
      {arrow('›', page + 1, page >= totalPages, words.nextPage)}
    </span>
  );
}

/** 页码钳制切片：列表增删后停留页自动收敛回有效范围（不越界、不空页）。 */
function usePaged<T>(items: readonly T[], size: number): { page: number; totalPages: number; slice: T[]; setPage(next: number): void } {
  const [rawPage, setPage] = React.useState(1);
  const totalPages = Math.max(1, Math.ceil(items.length / size));
  const page = Math.min(rawPage, totalPages);
  return { page, totalPages, slice: items.slice((page - 1) * size, page * size), setPage };
}

function FavoriteButton({ canvas }: { canvas: CanvasSpec }) {
  const words = useMessages().chat.canvasDock;
  const favorite = useCanvases((state) => state.favorite);
  const already = canvas.template.kind === 'library';
  return (
    <Tooltip title={already ? words.fromLibrary : words.favorite}>
      <Button
        type="text"
        size="small"
        aria-label={words.favoriteAria}
        icon={already ? <StarFilled style={{ color: '#eda100' }} /> : <StarOutlined />}
        onClick={(event) => {
          event.stopPropagation();
          if (!already) void favorite(canvas.canvasId).catch(() => undefined);
        }}
      />
    </Tooltip>
  );
}

function CanvasRow({ canvas }: { canvas: CanvasSpec }) {
  const words = useMessages().chat.canvasDock;
  const open = useCanvases((state) => state.open);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => open(canvas.canvasId)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          open(canvas.canvasId);
        }
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 8, width: '100%', border: '1px solid transparent', background: 'transparent', borderRadius: 8, padding: '6px 8px', cursor: 'pointer', minWidth: 0 }}
    >
      <span style={{ color: TEXT_SECONDARY, flex: 'none' }}>{iconOf(canvas)}</span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span style={{ display: 'block', fontSize: 12.5, color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{canvas.title}</span>
        <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>
          {canvasKindLabel(canvas)} · <span style={{ fontFamily: FONT_UTILITY }}>{clock(canvas.createdAt)}</span>
          {canvas.state === 'submitted' && ` · ${words.submitted}`}
        </span>
      </span>
      <FavoriteButton canvas={canvas} />
    </div>
  );
}

export function CanvasDock({ sessionId }: { sessionId?: string }) {
  const words = useMessages().chat.canvasDock;
  const canvases = useCanvases((state) => state.canvases);
  const open = useCanvases((state) => state.open);
  // 只取本会话的画布实例（会话身份没到 = 没有画布，见 store/canvases.sessionCanvases）
  const scoped = sessionCanvases(canvases, sessionId);
  const latest = scoped.length > 0 ? scoped[scoped.length - 1] : undefined;
  const rest = latest !== undefined ? scoped.slice(0, -1).reverse() : [];
  const restPaged = usePaged(rest, PAGE_SIZE);
  return (
    <div className="cpm-canvas-dock" style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}>
      {latest === undefined ? (
        <div style={{ fontSize: 12.5, color: TEXT_SECONDARY }}>{words.empty}</div>
      ) : (
        <>
          {/* 最新画布：内联小预览（点标题栏放大使用；多画布时其余收进下方列表） */}
          <div style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 10, background: BG_CONTAINER, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '7px 10px', borderBottom: `1px solid ${BORDER_SUBTLE}` }}>
              <span style={{ color: TEXT_SECONDARY, flex: 'none', fontSize: 12 }}>{iconOf(latest)}</span>
              <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 500, color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{latest.title}</span>
              <FavoriteButton canvas={latest} />
              <Tooltip title={words.expand}>
                <Button type="text" size="small" aria-label={words.expandAria} icon={<ExpandAltOutlined />} onClick={() => open(latest.canvasId)} />
              </Tooltip>
            </div>
            <div style={{ padding: 10, maxHeight: 300, overflow: 'hidden auto' }}>
              <CanvasRenderer canvas={latest} surface="dock" />
            </div>
          </div>
          {rest.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 2px' }}>
                <Typography.Text type="secondary" style={{ fontSize: 11 }}>
                  {words.more(rest.length)}
                </Typography.Text>
                <MiniPager page={restPaged.page} totalPages={restPaged.totalPages} onChange={restPaged.setPage} />
              </div>
              {restPaged.slice.map((canvas) => (
                <CanvasRow key={canvas.canvasId} canvas={canvas} />
              ))}
            </div>
          )}
        </>
      )}
      {/* 模板库入口：收藏的模板在「画布」页（舱内只放本会话的实例，不再列模板、不再写 tpl:id） */}
      <div className="cpm-canvas-dock-library" style={{ borderTop: `1px dashed ${BORDER_SUBTLE}`, paddingTop: 8, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 11, color: TEXT_SECONDARY }}>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{words.library}</span>
        <Link to="/canvases" style={{ fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>
          {words.manage}
        </Link>
      </div>
    </div>
  );
}
