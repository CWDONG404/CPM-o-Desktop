/**
 * 开始页摘要行里的「新会话归到哪个分组」下拉（pages/StartPage.tsx）：文件夹图标 + 无边框小下拉，选项 = 默认分组 + 用户自建分组。
 * 只有用户建过分组才渲染（调用方判断；没建过分组的新用户不多一个控件）。值读写 store/newSessionGroup（侧栏分组上点「新会话」也写它），
 * 开始说话时随 session.start.groupId 带上。类名 cpm-start-group 是样式挂点。
 */
import { FolderOutlined } from '@ant-design/icons';
import { Select } from 'antd';
import type { SessionGroupItem } from '@cpmo/protocol';
import { DEFAULT_SESSION_GROUP_ID } from '../../api/sessions';
import type { Messages } from '../../i18n/messages';
import { TEXT_SECONDARY } from '../../theme/tokens';

export interface StartGroupSelectProps {
  words: Messages['start']['group'];
  /** 用户自建分组（不含默认分组；调用方保证非空）。 */
  groups: readonly SessionGroupItem[];
  /** 当前生效的分组（已按 effectiveStartGroupId 校正：被删掉的分组显示成默认分组）。 */
  value: string;
  onChange(groupId: string): void;
}

export function StartGroupSelect({ words, groups, value, onChange }: StartGroupSelectProps) {
  return (
    <span className="cpm-start-group" style={{ display: 'inline-flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
      <FolderOutlined aria-hidden style={{ color: TEXT_SECONDARY, fontSize: 13 }} />
      <Select
        size="small"
        variant="borderless"
        aria-label={words.label}
        value={value}
        onChange={onChange}
        popupMatchSelectWidth={false}
        style={{ maxWidth: 200, fontSize: 13 }}
        options={[{ value: DEFAULT_SESSION_GROUP_ID, label: words.defaultGroup }, ...groups.map((group) => ({ value: group.id, label: group.name }))]}
      />
    </span>
  );
}
