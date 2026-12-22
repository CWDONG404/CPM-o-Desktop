/**
 * 边界把手（可视化 4px 热区；hover/拖拽时以强调色显示）。
 * 水平把手竖着放在两栏之间；垂直把手横着放在上下区之间。
 */
import type { CSSProperties } from 'react';
import { ACCENT, accentRgba } from '../theme/tokens';
import { useMessages } from '../i18n/messages';
import type { ResizeAxis } from '../hooks/useDragResize';

export interface ResizeHandleProps {
  axis: ResizeAxis;
  dragging: boolean;
  label: string;
  onMouseDown: (event: React.MouseEvent) => void;
  onDoubleClick?: () => void;
  style?: CSSProperties;
}

export function ResizeHandle({ axis, dragging, label, onMouseDown, onDoubleClick, style }: ResizeHandleProps) {
  const horizontal = axis === 'x';
  const m = useMessages();
  return (
    <div
      role="separator"
      aria-orientation={horizontal ? 'vertical' : 'horizontal'}
      aria-label={label}
      title={`${label} · ${m.common.doubleClickReset}`}
      onMouseDown={onMouseDown}
      onDoubleClick={onDoubleClick}
      style={{
        flex: 'none',
        width: horizontal ? 5 : '100%',
        height: horizontal ? '100%' : 5,
        cursor: horizontal ? 'col-resize' : 'row-resize',
        background: dragging ? ACCENT : 'transparent',
        transition: dragging ? 'none' : 'background .12s',
        zIndex: 5,
        ...style,
      }}
      onMouseEnter={(event) => {
        if (!dragging) (event.currentTarget as HTMLDivElement).style.background = accentRgba(0.35);
      }}
      onMouseLeave={(event) => {
        if (!dragging) (event.currentTarget as HTMLDivElement).style.background = 'transparent';
      }}
    />
  );
}
