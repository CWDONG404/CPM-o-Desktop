/**
 * 设置 › 音色 分组音色库区块的视图模型（纯函数，单测 test/voice-library-section.test.tsx）：
 * - 卡片分三段：「跟随模型设置」一张（默认，没选过就是它）→ 预置音色（随包 7 个，服务端顺序；名字按 preset.key 出当前语言，
 *   卡上标性别 · 语种、来源与许可（有链接就带），默认那个多一个「默认」小标签；可试听、可选用，没有改名 / 删除）→
 *   我的音色（导入 / 录制，可改名、可删；使用中的不能删）；空时一行引导（导入一段或录一段）；
 * - 提示：老核心没有 o5-adapter.voice → 不能选用；运行协议不是 semantic-v4 → 选用禁用 + 一句原因（库照常管理）；
 *   配置文件锁定 → 选用禁用 + 说明；会话进行中且选中的 ≠ 本场会话用的 → 「这场会话用的是 X，新选的从下一场开始」。
 */
import type { SessionVoiceState, VoiceInfo, VoicePresetInfo } from '@cpmo/protocol';
import type { Messages } from '../../../../i18n/messages';
import { VOICE_FOLLOW_MODEL, sessionVoiceName, voiceDisplayName, voiceRefAudioLangOf, type VoiceSetting, type VoiceUnavailable } from '../../../../utils/voiceLibrary';

type VoicesText = Messages['voices'];

export const FOLLOW_CARD_KEY = 'follow';

export interface VoiceCardModel {
  /** React key / data-voice（跟随模型设置 = 'follow'，其余 = 音色 id）。 */
  key: string;
  /** builtin = 随包但不是已知预置（老服务端 / 未来新增），按预置卡的口径出（不能改名删除）。 */
  kind: 'follow' | 'preset' | 'builtin' | 'user';
  /** 写进 o5-adapter.voice 的值（跟随模型设置 = ''）。 */
  id: string;
  name: string;
  meta: string;
  inUse: boolean;
  canPreview: boolean;
  /** 改名 / 删除按钮出不出（跟随模型设置、预置音色都不出：随包的不能改名删除）。 */
  manageable: boolean;
  /** 不能删的原因（使用中）；能删 = undefined。 */
  deleteBlocked?: string;
  /** 预置音色：「默认」小标签。 */
  isDefault?: boolean;
  /** 预置音色的来源与许可一行（专有名词 + SPDX；license 为空时只写来源）。 */
  credit?: { text: string; url?: string };
}

export interface VoiceNotice {
  key: 'core' | 'unavailable' | 'locked';
  type: 'info' | 'warning';
  message: string;
  /** 说明（逐行显示：各语言的句间标点 / 空格不同，不在这里拼接）。 */
  lines?: string[];
}

export interface VoiceSectionModel {
  /** 「跟随模型设置」那一张。 */
  follow: VoiceCardModel;
  /** semantic-v5 没有「跟随模型」音色，直接选择 URL 参数语言。 */
  showFollow?: boolean;
  /** 预置音色（含没带 preset 的随包音色）。 */
  presets: VoiceCardModel[];
  /** 我的音色（导入 / 录制）。 */
  mine: VoiceCardModel[];
  /** semantic-v5 不支持上传参考音色，因此不显示「我的音色」分组。 */
  showMine?: boolean;
  /** 「选用」为什么禁用（悬停说明）；可用 = undefined。 */
  selectBlocked?: string;
  notices: VoiceNotice[];
  sessionHint?: string;
}

export interface VoiceSectionInput {
  voices: readonly VoiceInfo[] | undefined;
  setting: VoiceSetting;
  unavailable: VoiceUnavailable | undefined;
  dialect: string;
  refAudioLang?: 'zh' | 'en';
  sessionVoice: SessionVoiceState | undefined;
}

/** 协议不可用的原因句。 */
export function unavailableText(reason: VoiceUnavailable, dialect: string, words: VoicesText): string {
  switch (reason) {
    case 'loading':
      return words.unavailable.loading;
    case 'semantic-v3':
      return words.unavailable.semanticV3;
    case 'realtime-plain':
      return words.unavailable.realtimePlain;
    case 'gpt-live':
      return words.unavailable.gptLive;
    default:
      return words.unavailable.other(dialect);
  }
}

/** 选用被挡住的原因（老核心 > 协议 > 配置文件锁定）；可用 = undefined。 */
export function selectBlockedOf(input: Pick<VoiceSectionInput, 'setting' | 'unavailable' | 'dialect'>, words: VoicesText): string | undefined {
  if (input.setting.missing) return words.section.coreMissing;
  if (input.unavailable !== undefined) return unavailableText(input.unavailable, input.dialect, words);
  if (input.setting.locked) return input.setting.file !== undefined ? words.section.locked(input.setting.file) : words.section.lockedNoFile;
  return undefined;
}

/** 说话语种 → 当前语言的说法（按 BCP 47 主语言；认不出的原样显示）。 */
export function presetLanguageText(language: string, words: VoicesText): string {
  const primary = language.split('-')[0]?.toLowerCase() ?? '';
  return primary === 'zh' ? words.card.language.zh : primary === 'en' ? words.card.language.en : language;
}

/** 来源与许可一行：「来源：X · Apache-2.0」；license 空只写来源；来源也空 = 随应用附带。 */
export function presetCredit(preset: Pick<VoicePresetInfo, 'source' | 'license' | 'sourceUrl'>, words: VoicesText): { text: string; url?: string } {
  const source = preset.source.trim();
  const license = preset.license.trim();
  const text = source === '' ? words.card.builtinTag : `${words.card.presetSource(source)}${license !== '' ? ` · ${license}` : ''}`;
  const url = preset.sourceUrl?.trim();
  return url !== undefined && /^https?:\/\//i.test(url) ? { text, url } : { text };
}

function cardOf(voice: VoiceInfo, current: string | undefined, words: VoicesText): VoiceCardModel {
  const inUse = current === voice.id;
  const base = { key: voice.id, id: voice.id, name: voiceDisplayName(voice, words.names), inUse, canPreview: true };
  const preset = voice.preset;
  if (preset !== undefined) {
    return {
      ...base,
      kind: 'preset',
      meta: words.card.presetMeta(words.card.gender[preset.gender] ?? preset.gender, presetLanguageText(preset.language, words)),
      manageable: false,
      ...(preset.isDefault ? { isDefault: true } : {}),
      credit: presetCredit(preset, words),
    };
  }
  if (voice.builtin) return { ...base, kind: 'builtin', meta: `${words.card.builtinTag} · ${words.card.duration(voice.durationSec)}`, manageable: false };
  const tag = voice.source === 'record' ? words.card.source.record : words.card.source.import;
  return {
    ...base,
    kind: 'user',
    meta: `${tag} · ${words.card.duration(voice.durationSec)}`,
    manageable: true,
    ...(inUse ? { deleteBlocked: words.card.deleteInUse } : {}),
  };
}

export function voiceSectionModel(input: VoiceSectionInput, words: VoicesText): VoiceSectionModel {
  const languageOnly = input.dialect === 'semantic-v5';
  const current = languageOnly && input.refAudioLang !== undefined
    ? input.voices?.find((voice) => voiceRefAudioLangOf(voice) === input.refAudioLang)?.id ?? input.setting.value
    : input.setting.value;
  const follow: VoiceCardModel = {
    key: FOLLOW_CARD_KEY,
    kind: 'follow',
    id: VOICE_FOLLOW_MODEL,
    name: words.names.follow,
    meta: words.card.followDetail,
    inUse: current === VOICE_FOLLOW_MODEL,
    canPreview: false,
    manageable: false,
  };
  const cards = (input.voices ?? []).map((voice) => cardOf(voice, current, words));
  const allPresets = cards.filter((card) => card.kind !== 'user');
  // semantic-v5 端点只接受 ref_audio_lang=zh/en，不上传本机参考 WAV。每种语言保留一个预置入口。
  const presets = languageOnly
    ? allPresets.filter((card, index, list) => {
        const voice = input.voices?.find((item) => item.id === card.id);
        const primary = voiceRefAudioLangOf(voice);
        return (primary === 'zh' || primary === 'en') && list.findIndex((candidate) => {
          const other = input.voices?.find((item) => item.id === candidate.id);
          return voiceRefAudioLangOf(other) === primary;
        }) === index;
      }).map((card) => {
        const voice = input.voices?.find((item) => item.id === card.id);
        const language = voiceRefAudioLangOf(voice);
        if (language === undefined) return card;
        return {
          ...card,
          credit: undefined,
          name: words.card.language[language],
          ...(voice?.preset !== undefined ? { meta: words.card.presetMeta(words.card.gender[voice.preset.gender] ?? voice.preset.gender, words.card.language[language]) } : {}),
        };
      })
    : allPresets;
  const mine = languageOnly ? [] : cards.filter((card) => card.kind === 'user');
  const notices: VoiceNotice[] = [];
  if (input.setting.missing) notices.push({ key: 'core', type: 'warning', message: words.section.coreMissing });
  else if (input.unavailable !== undefined && input.unavailable !== 'loading') {
    notices.push({ key: 'unavailable', type: 'info', message: words.section.unavailableTitle, lines: [unavailableText(input.unavailable, input.dialect, words), words.section.unavailableManage] });
  }
  if (!input.setting.missing && input.setting.locked) {
    notices.push({ key: 'locked', type: 'info', message: input.setting.file !== undefined ? words.section.locked(input.setting.file) : words.section.lockedNoFile });
  }
  const session = input.sessionVoice;
  const sessionHint = session !== undefined && current !== undefined && current !== session.id ? words.section.sessionHint(sessionVoiceName(session, input.voices, words.names)) : undefined;
  const selectBlocked = selectBlockedOf(input, words);
  return {
    follow,
    presets,
    mine,
    ...(languageOnly ? { showFollow: false, showMine: false } : {}),
    notices,
    ...(selectBlocked !== undefined ? { selectBlocked } : {}),
    ...(sessionHint !== undefined ? { sessionHint } : {}),
  };
}
