/**
 * 设置 › 音色（10-18 用户「音色不要放在端点里，你要不单独提供一个音色的一级菜单呢？」）：整个音色库区块从「模型与端点」挪到这里——
 * 跟随模型设置 / 预置音色 / 我的音色、导入音频 / 录一段、会话中提示、不可用说明（VoiceLibrarySection，原样搬）。
 * 分组不认领配置面（o5-adapter 仍归模型组）；深链 ?ns=o5-adapter&field=voice 与别名 ?g=voices / timbre 落到这里并滚到 voices 区块（fieldHomes.ts）。
 * 右侧说明栏兜底 = 分组名 + 一段说明（音色是什么、只对 semantic-v5 生效（通过参考音频语言选择音色）、会话开始时定下、可预置可导入可录）。
 * 走查定位：根节点 .cpm-voice-pane[data-pane="voice"]，区块 .cpm-voice-library[data-anchor="voices"]。
 */
import { useMessages } from '../../../../i18n/messages';
import { VoiceLibrarySection } from '../../models/voices/VoiceLibrarySection';
import { useSectionHelpFallback } from '../useSectionHelp';
import type { PaneProps } from './paneProps';

export function VoicePane({ section }: PaneProps) {
  const words = useMessages().voices;
  useSectionHelpFallback({ label: section.label, description: words.section.paneHelp });
  return (
    <div className="cpm-voice-pane" data-pane="voice">
      {/* 分组头已是「音色」，区块不再重复标题，只留导入 / 录一段两个按钮 */}
      <VoiceLibrarySection hideTitle />
    </div>
  );
}
