/**
 * 关闭前要确认的开关（危险的插件级开关 / 权限的授权确认，IA 1015 · 08-02 / 08-03 / 08-04）：
 * 打开直接生效；往「关」拨时不立即保存，先弹确认框（标题 + 后果 + 危险色「仍要关闭」），确认后才交给 onChange(false)，取消则开关保持原样。
 * 与拓扑页「停用（演练）」的 Popconfirm 同一做法；确认框挂在开关上，不往行里加说明文字。
 */
import { useState } from 'react';
import { Popconfirm, Switch } from 'antd';
import { useMessages } from '../../../i18n/messages';
import type { ConfirmOff } from './enabledSwitch';

export interface ConfirmOffSwitchProps {
  checked: boolean;
  disabled?: boolean;
  loading?: boolean;
  confirm: ConfirmOff;
  onChange: (checked: boolean) => void;
  'aria-label'?: string;
}

export function ConfirmOffSwitch({ checked, disabled, loading, confirm, onChange, 'aria-label': ariaLabel }: ConfirmOffSwitchProps) {
  const m = useMessages();
  const [open, setOpen] = useState(false);
  return (
    <Popconfirm
      open={open}
      title={confirm.title}
      description={<div className="cpm-cfg-confirm-off">{confirm.description}</div>}
      okText={confirm.okText}
      okButtonProps={{ danger: true }}
      cancelText={m.common.cancel}
      placement="left"
      // 只在往「关」拨时由 onChange 打开；点开关本身触发的「打开」请求忽略，点外面 / Esc 收起
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
      onConfirm={() => {
        setOpen(false);
        onChange(false);
      }}
      onCancel={() => setOpen(false)}
    >
      <Switch
        size="small"
        className="cpm-cfg-confirm-switch"
        checked={checked}
        disabled={disabled}
        loading={loading}
        aria-label={ariaLabel}
        onChange={(next) => {
          if (next) onChange(true);
          else setOpen(true);
        }}
      />
    </Popconfirm>
  );
}
