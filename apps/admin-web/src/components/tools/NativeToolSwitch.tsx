/**
 * 能力页 · 工具原生开关：直接写某配置面里的一个布尔键（o5-adapter 前台工具开关 / brain-tools 后台逐工具开关），热生效口径由各自配置面决定。
 * 2026-10-09 起这些开关只在能力页管理（设置表单里已隐藏，见 settings/capabilityHomes.ts），这里就是它们唯一的编辑点；
 * 10-15 改版后它是内建工具那一行的**主开关**（同一工具的三层开关不再并排出现，被单独关掉时由行上的警示 + 恢复表达）。
 * 配置文件提供该键时置灰并 tooltip 指明文件（服务端对它 400 拒写）；保存成功后让工具目录查询失效，最终状态同步刷新。
 */
import { Switch, Tooltip, message } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { fileLockHint } from '../ConfigForm';
import { useConfig, useConfigMutation } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';

export interface NativeToolSwitchProps {
  namespace: string;
  fieldKey: string;
  /** aria-label / toast 用的名字（工具名或字段标签）。 */
  label: string;
  /** 开关旁的说明（tooltip；缺省用注册表字段 help）。 */
  hint?: string;
}

export function NativeToolSwitch({ namespace, fieldKey, label, hint }: NativeToolSwitchProps) {
  const m = useMessages();
  const t = m.capabilities;
  const queryClient = useQueryClient();
  const { data } = useConfig(namespace);
  const mutation = useConfigMutation(namespace);
  const field = data?.fields.find((candidate) => candidate.key === fieldKey);
  if (field === undefined) return null;
  const fileHint = fileLockHint(data, [fieldKey]);
  const checked = field.value === true;
  return (
    <Tooltip title={fileHint ?? hint ?? field.uiHint.help}>
      <Switch
        size="small"
        checked={checked}
        disabled={fileHint !== undefined}
        loading={mutation.isPending}
        aria-label={t.row.switchAria.native(label)}
        data-native-switch={`${namespace}.${fieldKey}`}
        onChange={(value) =>
          mutation.mutate(
            { [fieldKey]: value },
            {
              onSuccess: () => {
                void message.success(value ? t.toast.enabled(label) : t.toast.disabled(label));
                void queryClient.invalidateQueries({ queryKey: ['tools'] });
              },
              onError: (error) => void message.error(t.toast.saveFailed(error instanceof Error ? error.message : String(error))),
            },
          )
        }
      />
    </Tooltip>
  );
}
