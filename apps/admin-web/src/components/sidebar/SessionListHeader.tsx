/**
 * 会话列表区顶部的小标题栏：「会话」+ 右侧「新建分组」小图标按钮。
 * （已归档不再从这里切换整表，改成列表底部的「已归档 (n)」折叠组，见 ArchivedSessionGroup。）
 */
import { FolderAddOutlined } from '@ant-design/icons';
import { Tooltip } from 'antd';
import { useMessages } from '../../i18n/messages';
import { TEXT_SECONDARY } from '../../theme/tokens';
import { MiniIconButton } from './sidebarShared';

export interface SessionListHeaderProps {
  onCreateGroup?: () => void;
}

export function SessionListHeader({ onCreateGroup }: SessionListHeaderProps) {
  const words = useMessages().shell.sidebar;
  return (
    <div className="cpm-side-list-head" style={{ display: 'flex', alignItems: 'center', gap: 2, minHeight: 28, padding: '10px 4px 2px 8px', flex: 'none' }}>
      <span className="cpm-side-group-label cpm-side-list-title" style={{ flex: 1, fontSize: 11, fontWeight: 500, color: TEXT_SECONDARY, opacity: 0.8 }}>
        {words.groups.title}
      </span>
      {onCreateGroup !== undefined && (
        <Tooltip title={words.groups.newGroup} placement="top" mouseEnterDelay={0.3}>
          <MiniIconButton label={words.groups.newGroup} onClick={onCreateGroup}>
            <FolderAddOutlined />
          </MiniIconButton>
        </Tooltip>
      )}
    </div>
  );
}
