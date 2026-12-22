/**
 * 能力页 · 前台工具的关联开关：o5-adapter 里不对应独立工具、但从属于某个工具的功能闸
 * （delegate_task 的「进度纪律文案」、show_card 的「大段内容卡片」）——10-15 改版后作为所属工具行下方的次级行。
 * 清单来自 settings/capabilityHomes.FOREGROUND_EXTRA_SWITCHES；标签 / 说明取注册表 uiHint（随语言覆盖）；写入走 NativeToolSwitch。
 * 次级行 id = tool-<工具名>-<配置键>（当前 tab 内唯一）。
 */
import { Typography } from 'antd';
import { useConfig } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { FOREGROUND_EXTRA_SWITCHES, toolAnchor } from '../settings/capabilityHomes';
import { NativeToolSwitch } from './NativeToolSwitch';

const NAMESPACE = 'o5-adapter';

/** 某个前台工具名下的关联开关次级行（没有关联开关 / 注册表没到 → 不渲染）。 */
export function ExtraSwitchRows({ tool }: { tool: string }) {
  const m = useMessages();
  const { data } = useConfig(NAMESPACE);
  const keys = FOREGROUND_EXTRA_SWITCHES[tool] ?? [];
  if (data === undefined || keys.length === 0) return null;
  const rows = keys.flatMap((key) => {
    const field = data.fields.find((candidate) => candidate.key === key);
    return field === undefined ? [] : [{ key, label: field.uiHint.label, help: field.uiHint.help }];
  });
  return (
    <>
      {rows.map((row) => (
        <div key={row.key} className="cap-row-sub" id={`${toolAnchor(tool)}-${row.key}`} data-extra-switch={row.key}>
          <span>
            {m.capabilities.row.extraSwitch} · {row.label}
          </span>
          <Typography.Text type="secondary" ellipsis={{ tooltip: row.help }} style={{ fontSize: 12, minWidth: 0 }}>
            {row.help ?? ''}
          </Typography.Text>
          <span>
            <NativeToolSwitch namespace={NAMESPACE} fieldKey={row.key} label={row.label} />
          </span>
        </div>
      ))}
    </>
  );
}
