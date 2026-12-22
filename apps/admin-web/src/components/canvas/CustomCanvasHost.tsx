/**
 * 自定义画布宿主（运行策略层，沙盒本体见 CanvasSandbox）：
 * 解决「演示/游戏在对话页上一直动」与「结束一闪而过」——
 * - 滚出视口自动挂起（IntersectionObserver），回来续跑；
 * - 放大弹窗打开同一画布时，流内实例让位挂起（同屏只跑一份）；
 * - 沙盒 emit('submit') / 服务端转 submitted → **结束定格**（画面停在最终帧）+「重新运行」重开一局；
 * - 手动 ⏸/▶ 随时可按；
 * - 右栏小预览（dock）对自定义画布不起沙盒，给封面卡「点击放大运行」（小窗里玩不了游戏，还白跑循环）。
 */
import React from 'react';
import { Button, Tooltip } from 'antd';
import { AppstoreOutlined, CaretRightOutlined, PauseOutlined, ReloadOutlined } from '@ant-design/icons';
import { BORDER_SUBTLE, SURFACE_SUBTLE, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { useCanvases, type CanvasSpec } from '../../store/canvases';
import { CanvasSandbox, type CanvasSandboxProps } from './CanvasSandbox';

export type CanvasSurface = 'inline' | 'dock' | 'modal';

type Phase = 'running' | 'pausedByUser' | 'ended';

export function CustomCanvasHost({
  canvas,
  code,
  surface,
  fill = false,
}: {
  canvas: CanvasSpec;
  code: CanvasSandboxProps['code'];
  surface: Exclude<CanvasSurface, 'dock'>;
  /** 全屏：沙盒铺满父容器高度（父级须是给定高度的 flex 列）。 */
  fill?: boolean;
}) {
  const sendEvent = useCanvases((state) => state.sendEvent);
  const openCanvasId = useCanvases((state) => state.openCanvasId);
  const [phase, setPhase] = React.useState<Phase>(canvas.state === 'submitted' ? 'ended' : 'running');
  /** 重开一局：换 key 重建 iframe（干净初始态，不依赖模板自己实现重置）。 */
  const [runKey, setRunKey] = React.useState(0);
  const wrapRef = React.useRef<HTMLDivElement>(null);
  const [inView, setInView] = React.useState(true);

  // 服务端 state 转 submitted（可能是另一面提交的）→ 本面同步定格；只在“变为 submitted”这一刻转，
  // 重新运行后停留 running（state 仍是 submitted，不能反复吸回 ended）
  const prevState = React.useRef(canvas.state);
  React.useEffect(() => {
    if (canvas.state === 'submitted' && prevState.current !== 'submitted') setPhase('ended');
    prevState.current = canvas.state;
  }, [canvas.state]);

  // 滚出视口自动挂起（仅流内；弹窗常驻可见）。嵌套滚动容器裁掉也算不可见
  React.useEffect(() => {
    if (surface !== 'inline') return;
    const el = wrapRef.current;
    if (el === null || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => setInView(entries[0]?.isIntersecting ?? true), { threshold: 0.1 });
    observer.observe(el);
    return () => observer.disconnect();
  }, [surface]);

  const modalTakeover = surface === 'inline' && openCanvasId === canvas.canvasId;
  const paused = phase !== 'running' || !inView || modalTakeover;

  const handleEvent = (action: string, payload: unknown): void => {
    if (action === 'submit') setPhase('ended');
    if (!canvas.interactive) return;
    void sendEvent(canvas.canvasId, { action, payload, ...(action === 'submit' ? { final: true } : {}) });
  };

  return (
    <div ref={wrapRef} style={{ minWidth: 0, ...(fill ? { flex: '1 1 0', minHeight: 0, display: 'flex', flexDirection: 'column' } : {}) }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6, marginBottom: 4, minHeight: 22 }}>
        {phase === 'ended' ? (
          <>
            <span style={{ fontSize: 11, color: TEXT_SECONDARY, background: SURFACE_SUBTLE, borderRadius: 6, padding: '2px 8px' }}>已结束 · 画面定格</span>
            <Button
              size="small"
              icon={<ReloadOutlined />}
              onClick={() => {
                setRunKey((key) => key + 1);
                setPhase('running');
              }}
              style={{ fontSize: 11.5 }}
            >
              重新运行
            </Button>
          </>
        ) : modalTakeover ? (
          <span style={{ fontSize: 11, color: TEXT_SECONDARY }}>已在放大窗口运行，此处暂停</span>
        ) : (
          <Tooltip title={phase === 'pausedByUser' ? '继续运行' : '暂停演示（画面定格，随时继续）'}>
            <Button
              type="text"
              size="small"
              aria-label={phase === 'pausedByUser' ? '继续运行画布' : '暂停画布'}
              icon={phase === 'pausedByUser' ? <CaretRightOutlined /> : <PauseOutlined />}
              onClick={() => setPhase((prev) => (prev === 'pausedByUser' ? 'running' : 'pausedByUser'))}
            />
          </Tooltip>
        )}
      </div>
      <CanvasSandbox key={runKey} code={code} data={canvas.data} dataVersion={canvas.dataVersion} paused={paused} fill={fill} onEvent={handleEvent} />
    </div>
  );
}

/** 右栏小预览的自定义画布封面：不起沙盒（游戏在小窗里没法玩，还常驻跑循环），点击放大运行。 */
export function CustomDockCover({ canvas }: { canvas: CanvasSpec }) {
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
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        border: `1px dashed ${BORDER_SUBTLE}`,
        borderRadius: 10,
        padding: '22px 12px',
        cursor: 'pointer',
        color: TEXT_SECONDARY,
      }}
    >
      <AppstoreOutlined style={{ fontSize: 20 }} />
      <span style={{ fontSize: 12.5, color: TEXT_PRIMARY }}>{canvas.title}</span>
      <span style={{ fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
        <CaretRightOutlined />
        交互演示 · 点击放大运行
      </span>
    </div>
  );
}
