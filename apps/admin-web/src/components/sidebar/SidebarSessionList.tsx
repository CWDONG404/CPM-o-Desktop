/**
 * 侧栏会话列表（展开态直接放在侧栏里；收起态放进「会话」图标的弹层里，同一个组件、variant='compact'）：
 * 主列表按分组展示，「已归档 (n)」是列表底部的折叠组（ArchivedSessionGroup）；写操作与确认框挂在 useSidebarActions。
 */
import { GroupedSessionList } from './GroupedSessionList';
import { useSidebarActions } from './useSidebarActions';

export interface SidebarSessionListProps {
  /** full = 展开态侧栏（撑满剩余高度）；compact = 收起态弹层（宽 260、最高 70vh、内部滚动）。 */
  variant?: 'full' | 'compact';
  /** 跳转（打开会话 / 新建会话 / 回对话页）之后的回调：弹层据此关掉自己。 */
  onNavigate?: () => void;
}

export function SidebarSessionList({ variant = 'full', onNavigate }: SidebarSessionListProps) {
  const actions = useSidebarActions(onNavigate);
  const compact = variant === 'compact';
  return (
    <div
      className={compact ? 'cpm-side-sessions is-compact' : 'cpm-side-sessions'}
      style={{ display: 'flex', flexDirection: 'column', minHeight: 0, minWidth: 0, ...(compact ? { width: 260, maxHeight: '70vh' } : { flex: 1 }) }}
    >
      <GroupedSessionList actions={actions} onNavigate={onNavigate} maxHeight={compact ? 'calc(70vh - 40px)' : undefined} />
      {actions.holder}
    </div>
  );
}
