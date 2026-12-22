/**
 * 新建 / 重命名分组的小弹窗：一个输入框，回车确认、首尾空白去掉、最多 40 字（= @cpmo/protocol SESSION_GROUP_NAME_MAX；前端只类型依赖 protocol，此处写死）。
 * 重名（服务端 409）等错误由调用方经 error 显示在输入框下面，弹窗不关。
 */
import { useEffect, useState } from 'react';
import { Input, Modal, Typography } from 'antd';
import { useMessages } from '../../i18n/messages';

export const GROUP_NAME_MAX = 40;

export interface GroupNameModalProps {
  open: boolean;
  mode: 'create' | 'rename';
  initialName?: string;
  pending: boolean;
  error?: string;
  onSubmit: (name: string) => void;
  onCancel: () => void;
  /** 输入变化时清掉上一次的错误提示。 */
  onEdit?: () => void;
}

export function GroupNameModal({ open, mode, initialName = '', pending, error, onSubmit, onCancel, onEdit }: GroupNameModalProps) {
  const words = useMessages().shell.sidebar.groups;
  const [value, setValue] = useState(initialName);
  useEffect(() => {
    if (open) setValue(initialName);
  }, [open, initialName]);
  const name = value.trim();
  const disabled = name === '' || (mode === 'rename' && name === initialName.trim());
  const submit = (): void => {
    if (!disabled && !pending) onSubmit(name);
  };
  return (
    <Modal
      open={open}
      title={mode === 'create' ? words.createTitle : words.renameTitle}
      okText={mode === 'create' ? words.create : words.save}
      okButtonProps={{ disabled, loading: pending }}
      onOk={submit}
      onCancel={onCancel}
      width={380}
      destroyOnHidden
      className="cpm-side-group-modal"
    >
      <Input
        autoFocus
        value={value}
        maxLength={GROUP_NAME_MAX}
        showCount
        status={error !== undefined ? 'error' : undefined}
        placeholder={words.namePlaceholder}
        aria-label={words.namePlaceholder}
        onChange={(event) => {
          setValue(event.target.value);
          onEdit?.();
        }}
        onPressEnter={(event) => {
          // 输入法上屏的那下回车不算确认（WebKit 先派 compositionend 再派 keyCode 229 的 keydown）
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          submit();
        }}
      />
      {error !== undefined && (
        <Typography.Text type="danger" style={{ display: 'block', fontSize: 12, marginTop: 6 }}>
          {error}
        </Typography.Text>
      )}
    </Modal>
  );
}
