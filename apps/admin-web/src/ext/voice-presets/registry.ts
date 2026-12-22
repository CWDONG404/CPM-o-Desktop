/**
 * 前台语音模型「一键配置（预设）」这个可选扩展点的契约与注册表。
 *
 * 一条预设 = 一个**具体服务商的现成接入口径**（地址 / 协议 / 端点设置 / 整套配方），所以它天然是
 * 「本发行带不带」的东西：本发行带了一条，公开发行没有。注册表为空时入口自然消失
 * （VoicePresetEntry 渲染 null、编辑器顶部「从预设填入」下拉不出现），列表仍然可以「新增」手填——
 * 手填那条路本来就是一等公民，不是降级形态（§6「空值隐藏入口」）。
 *
 * 契约里不出现任何预设自己的概念（服务名、官方地址、要不要 Token 都是预设自己的事），也不放文字：
 * 显示名 / 入口文案 / 悬停说明由预设自带六语文案（words），这样「装不装这条预设」不再是通用文案包的结构差异
 * （与 ext/session-push 的自带目标文案同一口径）。
 *
 * 注册在模块求值期完成（见 ./index.ts 的 import.meta.glob），所以 React 渲染开始时注册表已经定型。
 */
import type { Locale } from '../../i18n/locale';
import type { DecodingPolicy, SavedVoiceEndpoint, VoiceDialect } from '../../components/settings/models/savedModels';
import type { VoiceProviderId } from '../../components/settings/models/voiceProviders';

/** 预设自带的文案（当前语言）。 */
export interface VoicePresetWords {
  /** 条目显示名（也是编辑器「从预设填入」下拉里的名字、一键添加时写进条目的名称）。 */
  label: string;
  /** 入口按钮文案（例：一键添加 XXX）。 */
  action: string;
  /** 悬停时发到右侧解释面板的一段说明。 */
  help: string;
}

/**
 * 一条预设（字段名同 SavedVoiceEndpoint / o5-adapter 运行键名）。
 * id 是开放字符串、不做联合收窄：公开发行里一条都没有，内部发行可以有若干条，
 * 任何按 id 分支的公共代码都是错的。
 */
export interface VoicePreset {
  id: string;
  provider: VoiceProviderId;
  backendWsUrl: string;
  dialect: VoiceDialect;
  tlsInsecureSkipVerify: boolean;
  standaloneEnabled: boolean;
  /** 壳文本段（`[]` = 无壳）。 */
  systemSegments: readonly string[];
  systemRefAudioPath: string;
  ttsPromptAudioPath: string;
  /** `{}` = 跟随部署。 */
  unitPolicy: Readonly<Record<string, unknown>>;
  /** 空串 = 跟随部署（session.init 不带 checkpoint_profile_id）。 */
  checkpointProfileId: string;
  decodingPolicy: DecodingPolicy;
  /** 本预设在某个语言下的文案（预设自带，不进通用文案包）。 */
  words: (locale: Locale) => VoicePresetWords;
}

/** 预设落到条目上的字段（words 不是条目字段，不在其中）。 */
export type VoicePresetFields = Pick<
  SavedVoiceEndpoint,
  'provider' | 'backendWsUrl' | 'dialect' | 'tlsInsecureSkipVerify' | 'standaloneEnabled' | 'systemSegments' | 'systemRefAudioPath' | 'ttsPromptAudioPath' | 'unitPolicy' | 'checkpointProfileId' | 'decodingPolicy'
>;

const registered: VoicePreset[] = [];

/**
 * 自带预设在模块求值期调用（见 ./providers）。同 id 重复注册以最后一次为准（单测换装假预设用）；
 * 顺序 = 注册顺序，入口按钮用第一条。
 */
export function registerVoicePreset(preset: VoicePreset): void {
  const at = registered.findIndex((item) => item.id === preset.id);
  if (at >= 0) registered[at] = preset;
  else registered.push(preset);
}

/** 清空注册表（只给单测复原用；公开发行的缺省形态就是空）。 */
export function clearVoicePresets(): void {
  registered.length = 0;
}

/** 本发行带的预设；一条都没有就是空数组（公开发行的缺省形态）。 */
export function voicePresets(): readonly VoicePreset[] {
  return registered;
}
