/**
 * 侧栏各部件共用的小东西：侧栏底色 / 线色 token、状态圆点、小标题、行尾 / 分组头的小图标按钮。
 * 样式钩子（hover / 显隐 / 玻璃外观）见 ./sidebar.css 与 theme/glass-a2.css 第 2 节。
 */
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { LINE_STRONG, SIDEBAR_BG_RAW, TEXT_SECONDARY, themeVar } from '../../theme/tokens';
import './sidebar.css';

/** 侧栏浅底（比页面底再深一档，参考产品均为浅侧栏；随配色，原值暖灰 #ECEAE1）；玻璃模式由 glass.css 换成浮动玻璃面。 */
export const SIDEBAR_BG = themeVar('--cpm-sidebar-bg', SIDEBAR_BG_RAW);
export const SIDEBAR_LINE = themeVar('--cpm-sidebar-line', LINE_STRONG);

/** 计入「进行中」的任务状态（侧栏会话行的后台任务标记、任务入口角标）。 */
export const ACTIVE_TASK_STATUSES: readonly string[] = ['pending', 'running', 'waiting_tool', 'paused'];

export function Dot({ color, pulse = false }: { color: string; pulse?: boolean }) {
  return (
    <span
      aria-hidden
      style={{
        width: 8,
        height: 8,
        borderRadius: '50%',
        background: color,
        display: 'inline-block',
        flex: 'none',
        boxShadow: pulse ? `0 0 0 3px ${color}33` : undefined,
      }}
    />
  );
}

/** 侧栏小标题（「当前会话」等；玻璃外观里 glass-a2.css 去掉它的半透明）。 */
export function GroupLabel({ children }: { children: ReactNode }) {
  return (
    <div className="cpm-side-group-label" style={{ fontSize: 11, color: TEXT_SECONDARY, padding: '12px 8px 4px', opacity: 0.8 }}>
      {children}
    </div>
  );
}

/**
 * 22×22 的小图标按钮（会话行尾 / 分组头 / 列表标题栏）：原生 button（不吃 antd 玻璃按钮族的胶囊与透镜），
 * 点击 / 回车不冒泡到所在的行（行自己的 onClick 是「打开」）。pressed = 切换按钮的选中态（aria-pressed + .is-on）。
 */
export const MiniIconButton = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { label: string; pressed?: boolean; danger?: boolean }>(
  function MiniIconButton({ label, pressed, danger, className, onClick, onKeyDown, children, ...rest }, ref) {
    const classes = ['cpm-side-mini-btn', pressed === true ? 'is-on' : '', danger === true ? 'is-danger' : '', className ?? ''].filter((item) => item !== '').join(' ');
    return (
      <button
        ref={ref}
        type="button"
        aria-label={label}
        aria-pressed={pressed}
        className={classes}
        onClick={(event) => {
          event.stopPropagation();
          onClick?.(event);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          onKeyDown?.(event);
        }}
        {...rest}
      >
        {children}
      </button>
    );
  },
);
