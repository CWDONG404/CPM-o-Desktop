/**
 * 语音模型预设扩展点的消费面（公共代码只从这里取东西，不直接碰任何预设文件）。
 *
 * 自带预设的装载：`import.meta.glob('./providers/*.ts', { eager: true })` —— 目录里有文件就在模块求值期
 * 被静态引入并自行注册；目录空着 / 整个目录不在（公开发行）时 glob 返回空集，构建与类型检查都不会出错。
 * 公共代码里不能出现指向预设文件的静态 import，否则少一个文件就是 TS2307 + 打包失败。
 */
import { useMemo } from 'react';
import { useLocale } from '../../i18n/locale';
import { voicePresets, type VoicePreset, type VoicePresetWords } from './registry';

// 自带预设（公开发行里这个目录不存在，glob 得到空集）。只要副作用，不要返回值。
void import.meta.glob('./providers/*.ts', { eager: true });

export {
  clearVoicePresets,
  registerVoicePreset,
  voicePresets,
  type VoicePreset,
  type VoicePresetFields,
  type VoicePresetWords,
} from './registry';

/** 当前语言下这条预设的文案。 */
export function useVoicePresetWords(preset: VoicePreset): VoicePresetWords {
  const locale = useLocale();
  return useMemo(() => preset.words(locale), [preset, locale]);
}

/** 当前语言下全部预设的显示名（编辑器判断「名称还是某个预设填的」时用）。 */
export function useVoicePresetLabels(): readonly string[] {
  const locale = useLocale();
  return useMemo(() => voicePresets().map((preset) => preset.words(locale).label), [locale]);
}
