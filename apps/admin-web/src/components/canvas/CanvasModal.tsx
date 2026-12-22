/**
 * 画布放大弹窗（全局挂一次）：普通放大 / 全屏两态（KUI InteractiveContainer 的 viewMode 思路重写）。
 * 由 store.openCanvasId 驱动——画布区行点开、对话流内联条目点开走同一入口。
 *
 * - 右上角「收藏 / 全屏 / 关闭」是同一组按钮（不用 antd 自带的关闭钮：它绝对定位在角上，跟标题栏里的按钮对不齐）；
 * - 全屏贴顶时标题栏让出桌面壳的标题栏区（--cpm-titlebar-inset，浏览器里为 0）：那条拖动条层级压在弹窗之上，
 *   按钮落在它下面会点不到——点上去变成拖窗口（与 glass.css 里抽屉的处理同一口径）；
 * - 全屏时内容区按剩余高度铺满：自定义画布的 iframe 与图表跟着撑满（fill），不再停在普通弹窗的高度；
 * - Esc 照常关闭。
 */
import React from 'react';
import { Button, Modal, Tooltip } from 'antd';
import { CloseOutlined, CompressOutlined, ExpandOutlined, StarFilled, StarOutlined } from '@ant-design/icons';
import { BORDER_SUBTLE, FONT_UTILITY, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { useCanvases } from '../../store/canvases';
import { CanvasRenderer, canvasKindLabel } from './CanvasRenderer';

/** 全屏时标题栏上沿：桌面壳标题栏让出区（浏览器里 0px）再留一点呼吸。 */
const FULLSCREEN_TOP_PADDING = 'calc(var(--cpm-titlebar-inset, 0px) + 12px)';

export function CanvasModal() {
  const openCanvasId = useCanvases((state) => state.openCanvasId);
  const open = useCanvases((state) => state.open);
  const favorite = useCanvases((state) => state.favorite);
  const canvas = useCanvases((state) => state.canvases.find((item) => item.canvasId === state.openCanvasId));
  const [fullscreen, setFullscreen] = React.useState(false);
  React.useEffect(() => {
    if (openCanvasId === null) setFullscreen(false);
  }, [openCanvasId]);
  if (canvas === undefined) return null;
  const favorited = canvas.template.kind === 'library';
  const close = (): void => open(null);
  return (
    <Modal
      open={openCanvasId !== null}
      onCancel={close}
      closable={false}
      footer={null}
      width={fullscreen ? '100vw' : 'min(1080px, 94vw)'}
      style={fullscreen ? { top: 0, maxWidth: '100vw', margin: 0, padding: 0 } : { top: 32 }}
      styles={{
        content: fullscreen
          ? { height: '100vh', borderRadius: 0, display: 'flex', flexDirection: 'column', padding: `${FULLSCREEN_TOP_PADDING} 20px 16px` }
          : {},
        header: fullscreen ? { flex: 'none', marginBottom: 10 } : {},
        body: fullscreen ? { flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' } : {},
      }}
      destroyOnHidden
      title={
        <span style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span style={{ color: TEXT_PRIMARY, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{canvas.title}</span>
          <span style={{ fontSize: 12, color: TEXT_SECONDARY, fontWeight: 400, flex: 'none' }}>
            {canvasKindLabel(canvas)} · <span style={{ fontFamily: FONT_UTILITY }}>{canvas.canvasId}</span>
            {canvas.state === 'submitted' && ' · 已提交'}
          </span>
          <span style={{ flex: 1 }} />
          <span
            role="toolbar"
            aria-label="画布操作"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 2, padding: 2, flex: 'none', borderRadius: 8, border: `1px solid ${BORDER_SUBTLE}`, background: SURFACE_SUBTLE }}
          >
            <Tooltip title={favorited ? '本就来自收藏模板' : '收藏为模板'}>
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
            <Tooltip title={fullscreen ? '退出全屏' : '全屏'}>
              <Button type="text" size="small" aria-label="全屏切换" icon={fullscreen ? <CompressOutlined /> : <ExpandOutlined />} onClick={() => setFullscreen((prev) => !prev)} />
            </Tooltip>
            <Tooltip title="关闭（Esc）">
              <Button type="text" size="small" aria-label="关闭画布" icon={<CloseOutlined />} onClick={close} />
            </Tooltip>
          </span>
        </span>
      }
    >
      <div
        style={{
          borderTop: `1px solid ${BORDER_SUBTLE}`,
          paddingTop: fullscreen ? 12 : 14,
          ...(fullscreen ? { flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column', overflowY: 'auto' } : { maxHeight: '76vh', overflowY: 'auto' }),
        }}
      >
        {canvas.description !== undefined && canvas.description !== '' && (
          <div style={{ fontSize: 12.5, color: TEXT_SECONDARY, marginBottom: 10, flex: 'none' }}>{canvas.description}</div>
        )}
        <CanvasRenderer canvas={canvas} expanded fill={fullscreen} surface="modal" />
      </div>
    </Modal>
  );
}
