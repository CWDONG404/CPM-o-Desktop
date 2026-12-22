/**
 * 开始页「音色」下拉的纯函数（StartVoiceSelect / StartPage 摘要行 / 单测共用）。
 * 决策：写的是全局设置 o5-adapter.voice（不进 sessionPrefs / session.start）——音色库与选择都在服务端，设置页与开始页必须一致，
 * 桌宠等其它入口开会话也按同一个设置。
 * - 选项（antd 分组）：跟随模型设置（''，不分组）→「预置音色」组（随包 7 个，名字按 preset.key 出当前语言）→「我的音色」组（库里的名字，空组不出）；
 *   列表还没到时预置组先给默认音色（id 固定）；当前值不在列表里（已删 / 列表还没到）时补一项它自己，不误显示成别的音色；
 */
import type { VoiceInfo } from '@cpmo/protocol';
import type { Messages } from '../../i18n/messages';
import { selectBlockedOf } from '../settings/models/voices/voiceLibraryModel';

type VoicesText = Messages['voices'];

export interface StartVoiceOption {
  value: string;
  label: string;
}

export interface StartVoiceGroup {
  /** 分组键（data 属性 / React key）。 */
  key: 'presets' | 'mine';
  label: string;
  options: StartVoiceOption[];
}

export interface StartVoiceInput {
  setting: VoiceSetting;
  voices: readonly VoiceInfo[] | undefined;
  unavailable: VoiceUnavailable | undefined;
  dialect: string;
}

export interface StartVoiceModel {
  /** 下拉当前值（配置没到 = undefined）。 */
  value: string | undefined;
  /** 下拉选项：第一项「跟随模型设置」，其后是分组。 */
  options: Array<StartVoiceOption | StartVoiceGroup>;
  /** 禁用原因（悬停说明）；可选 = undefined。 */
  disabledReason?: string;
}

export function startVoiceModel(input: StartVoiceInput, words: VoicesText): StartVoiceModel {
  const follow: StartVoiceOption = { value: VOICE_FOLLOW_MODEL, label: words.names.follow };
  const library = input.voices ?? [];
  // 列表还没到时预置组先给默认音色（随包、id 固定）
  const known = [follow, ...presets, ...mine].some((option) => option.value === value);
  // 当前值不在列表里：补到它该在的组（列表没到写省略号，到了写「找不到」）
  if (value !== undefined && !known) {
    const extra = { value, label: input.voices === undefined ? '…' : voiceNameOfId(value, input.voices, words.names) };
    (value.startsWith(VOICE_BUILTIN_PREFIX) ? presets : mine).push(extra);
  }
  const groups: StartVoiceGroup[] = [{ key: 'presets', label: words.start.groupPresets, options: presets }, ...(mine.length > 0 ? [{ key: 'mine' as const, label: words.start.groupMine, options: mine }] : [])];
  const disabledReason = selectBlockedOf(input, words);
}

/** 下拉里所有可选项（打平分组；单测 / 查找用）。 */
export function flatVoiceOptions(options: StartVoiceModel['options']): StartVoiceOption[] {
  return options.flatMap((option) => ('options' in option ? option.options : [option]));
}

export function startVoiceSummary(input: Pick<StartVoiceInput, 'setting' | 'voices' | 'unavailable'>, words: VoicesText): string | undefined {
  const value = input.setting.value;
  if (value === undefined || value === VOICE_FOLLOW_MODEL || input.unavailable !== undefined || input.setting.missing) return undefined;
  return voiceNameOfId(value, input.voices, words.names);
}
