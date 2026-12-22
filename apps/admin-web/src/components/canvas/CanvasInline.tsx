/**
 * 对话流内联画布：据 canvasId 订阅画布 store 实况渲染（update_canvas 刷数据时流内同步刷新）。
 * 有界高度 + 头部放大按钮（与画布区/弹窗同一入口）；画布已被挤出/服务重启时降级为一行说明。
 */
import React from 'react';
import { Button, Tooltip } from 'antd';
import { ExpandAltOutlined, StarFilled, StarOutlined } from '@ant-design/icons';
import { BG_CONTAINER, BORDER_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { useCanvases } from '../../store/canvases';
import { CanvasRenderer, canvasKindLabel } from './CanvasRenderer';

export function CanvasInline({ canvasId, title }: { canvasId: string; title: string }) {
  const canvas = useCanvases((state) => state.canvases.find((item) => item.canvasId === canvasId));
  const open = useCanvases((state) => state.open);
  const favorite = useCanvases((state) => state.favorite);
  if (canvas === undefined) {
    return (
      <span style={{ fontSize: 12, color: TEXT_SECONDARY }}>
        画布「{title}」已不在展示区（被新画布挤出或服务重启）。
      </span>
    );
  }
  const favorited = canvas.template.kind === 'library';
  return (
    <div style={{ border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 10, background: BG_CONTAINER, maxWidth: 620, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', borderBottom: `1px solid ${BORDER_SUBTLE}` }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 500, color: TEXT_PRIMARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {canvas.title}
        </span>
        <span style={{ fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>
          {canvasKindLabel(canvas)}
          {canvas.state === 'submitted' && ' · 已提交'}
        </span>
        <Tooltip title={favorited ? '本就来自收藏模板' : '收藏画布为模板'}>
          <Button
            type="text"
            size="small"
            aria-label="收藏画布"
            icon={favorited ? <StarFilled style={{ color: '#eda100' }} /> : <StarOutlined />}
            onClick={() => {
              if (!favorited) void favorite(canvas.canvasId).catch(() => undefined);
            }}
          />
        </Tooltip>
        <Tooltip title="放大使用">
          <Button type="text" size="small" aria-label="放大画布" icon={<ExpandAltOutlined />} onClick={() => open(canvas.canvasId)} />
        </Tooltip>
      </div>
      <div style={{ padding: 12, maxHeight: 420, overflow: 'hidden auto' }}>
        <CanvasRenderer canvas={canvas} />
      </div>
    </div>
  );
}
