/**
 * 「模型与端点 › 前台语音模型」的一键配置入口（预设数据在 ext/voice-presets 扩展点，纯函数在 voicePresets.ts）：
 *
 *   前台语音模型            [拉取原生配方] [高级设置（N）›] [⚡ 一键添加 XXX] [+ 新增]   ← 分区标题行（variant=button）
 *   还没有保存的配置，点「新增」添加一条 · 或者 一键添加 XXX                        ← 空列表提示（variant=link）
 *
 * - **本发行一条预设都没带时整个入口不渲染**（返回 null，§6「空值隐藏入口」）：列表仍然可以「新增」手填，
 *   手填那条路本来就是一等公民，不是降级形态；
 * - 点了 = onAddPreset(id)：打开编辑器并按预设预填，用户点「保存并使用」才写运行键（这里不写任何东西）；
 * - 列表里已有同地址的条目（entryForPreset）：不再打开新增，改为确认气泡「列表里已有同地址的「X」」+「直接使用」
 *   → onUseExisting(那条, 预设 id)（容器按预设补齐那条的空缺后「使用」，见 voicePresets.existingEntryActivation）；
 * - 入口用表里第一个预设（以后预设多了改成「从预设添加 ▾」下拉；编辑器顶部「从预设填入」已列出全部）；
 * - 按钮文案由预设自带（VoicePreset.words，六语），不进通用文案包——通用文案包里只剩与具体预设无关的几句。
 * 悬停发布预设说明到右侧解释面板（与 SettingRow 同一个 store）。纯 props，单测静态渲染。
 */
import { ThunderboltOutlined } from '@ant-design/icons';
import { Button, Popconfirm } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { useSettingsHelp } from '../../../store/settingsHelp';
import { useVoicePresetWords, voicePresets, type VoicePreset } from '../../../ext/voice-presets';
import type { SavedEntry, SavedVoiceEndpoint } from './savedModels';
import { entryForPreset, type VoicePresetId } from './voicePresets';

export interface VoicePresetEntryProps {
  entries: readonly SavedEntry[];
  /** button = 分区标题行的按钮；link = 空列表提示里的文字按钮。 */
  variant?: 'button' | 'link';
  /** 正在「使用」的条目 id：正好是同地址的那条时按钮转圈。 */
  busyId?: string;
  onAddPreset: (id: VoicePresetId) => void;
  onUseExisting: (entry: SavedVoiceEndpoint, id: VoicePresetId) => void;
}

/**
 * 本发行带了预设才渲染入口；一条都没带（公开发行）直接 null。
 * 判空放在外层、取文案的 hook 放在内层组件：这样「有没有预设」不会变成条件调用 hook。
 */
export function VoicePresetEntry(props: VoicePresetEntryProps) {
  const preset = voicePresets()[0];
  if (preset === undefined) return null;
  return <PresetButton {...props} preset={preset} />;
}

function PresetButton({ entries, variant = 'button', busyId, onAddPreset, onUseExisting, preset }: VoicePresetEntryProps & { preset: VoicePreset }) {
  const m = useMessages();
  const t = m.settings.modelsPanel.presets;
  const publish = useSettingsHelp((state) => state.publish);
  const clear = useSettingsHelp((state) => state.clear);
  const text = useVoicePresetWords(preset);
  const existing = entryForPreset(entries, preset);
  const link = variant === 'link';
  const button = (
    <Button
      size="small"
      type={link ? 'link' : 'default'}
      className="cpm-model-preset-add"
      data-preset={preset.id}
      data-existing={existing?.id ?? ''}
      icon={link ? undefined : <ThunderboltOutlined />}
      loading={existing !== undefined && existing.id === busyId}
      style={link ? { padding: 0, height: 'auto', fontSize: 12.5 } : undefined}
      onMouseEnter={() => publish({ title: text.action, text: text.help, meta: [{ label: m.settings.modelsPanel.list.meta.endpoint, value: preset.backendWsUrl }] })}
      onMouseLeave={clear}
      {...(existing === undefined ? { onClick: () => onAddPreset(preset.id) } : {})}
    >
      {text.action}
    </Button>
  );
  if (existing === undefined) return button;
  return (
    <Popconfirm
      title={t.exists(existing.label)}
      description={t.existsDetail}
      okText={t.useExisting}
      cancelText={m.common.cancel}
      onConfirm={() => onUseExisting(existing, preset.id)}
    >
      {button}
    </Popconfirm>
  );
}
