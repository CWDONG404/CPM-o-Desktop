/**
 * 「系统提示词」分组接管的配置字段（纯数据 + 纯函数，无 React；settingsSections / 紧凑行 / 二级弹窗计数 / 搜索 / 单测共用）。
 *
 * 2026-10-14 用户：「系统提示词单独给一个设置，我现在没找到设置的地方」——提示词字段原来散在 对话 › 会话接入（interaction 面）
 * 与 模型与端点 › 后台任务模型 › 高级设置（brain 面）里。现在统一归 设置 › 系统提示词（PromptsPane）：
 * - 深链 ?ns=<ns>&field=<下表字段> 一律落到该分组并高亮对应行（就绪清单与「提示词可能已过期」提醒发的就是这些深链）；
 * - 其它分组的紧凑行与二级「高级设置」弹窗不再显示它们（避免两处可改），计数同口径（rowHiddenFieldsOf）。
 *
 * 2026-10-16 全量放出：FOREGROUND_PROMPT_KEYS（interaction 面所有前台段两语种键 + customPromptLanguages + backfillSpeakDirective）
 * + brain 五个键 + brain-router.systemPrompt，都归系统提示词分组。
 */
import { BACKGROUND_PROMPT_FIELDS, BACKFILL_SPEAK_DIRECTIVE_KEY, FOREGROUND_PROMPT_KEYS } from '../../utils/promptSegments';
import { hiddenFieldsOf } from './capabilityHomes';
import { homedFieldsOf } from './fieldHomes';
import { CUSTOM_PROMPT_LANGUAGES_KEY, type PromptLanguageBase } from '../../utils/promptLanguages';

/** 后台任务模型系统提示词（brain 面；各语种共用）。 */
export const BRAIN_SYSTEM_PROMPT = { namespace: 'brain', key: 'systemPrompt' } as const;
/** 语音模型提示词所在的配置面。 */
export const PROMPT_NAMESPACE = 'interaction';
/** 委派路由器提示词所在的配置面。 */
export const BRAIN_ROUTER_NAMESPACE = 'brain-router';

/**
 * namespace → 归系统提示词分组的字段（顺序 = 分组里的出场顺序）。
 * interaction：所有前台段两语种键 + customPromptLanguages + backfillSpeakDirective；
 * brain：五个键（按拼装顺序）；brain-router：systemPrompt。
 */
export const PROMPT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  [PROMPT_NAMESPACE]: [
    ...FOREGROUND_PROMPT_KEYS,
    CUSTOM_PROMPT_LANGUAGES_KEY,
    BACKFILL_SPEAK_DIRECTIVE_KEY,
  ],
  brain: BACKGROUND_PROMPT_FIELDS.filter((f) => f.namespace === 'brain').map((f) => f.key),
  [BRAIN_ROUTER_NAMESPACE]: BACKGROUND_PROMPT_FIELDS.filter((f) => f.namespace === 'brain-router').map((f) => f.key),
};

/** 某配置面里归系统提示词分组的字段（没有则空数组）。 */
export function promptFieldsOf(namespace: string): readonly string[] {
  return PROMPT_FIELDS[namespace] ?? [];
}

export function isPromptField(namespace: string | undefined | null, field: string | undefined | null): boolean {
  if (namespace === undefined || namespace === null || field === undefined || field === null) return false;
  return promptFieldsOf(namespace).includes(field);
}

/** 通用紧凑行 / 二级弹窗里不出的字段 = 归能力页管的（capabilityHomes）+ 归系统提示词分组的 + 归专属分组区块的（fieldHomes：o5-adapter.voice → 音色分组）。 */
export function rowHiddenFieldsOf(namespace: string): readonly string[] {
  const prompts = promptFieldsOf(namespace);
  const capability = hiddenFieldsOf(namespace);
  const homed = homedFieldsOf(namespace);
  return prompts.length === 0 && homed.length === 0 ? capability : [...capability, ...prompts, ...homed];
}

/**
 * 深链字段 → 该先切到哪个内置语种。
 * interaction 面：En 结尾的键 → en，其余前台段键 → zh-CN（customPromptLanguages / backfillSpeakDirective 不切语种）。
 */
export function builtinBaseOfField(namespace: string, field: string): PromptLanguageBase | undefined {
  if (namespace !== PROMPT_NAMESPACE) return undefined;
  if (field === CUSTOM_PROMPT_LANGUAGES_KEY || field === BACKFILL_SPEAK_DIRECTIVE_KEY) return undefined;
  if (field.endsWith('En')) return 'en';
  // 检查是否是已知前台段键（zh-CN 键 = 段 id 本身，不带 En）
  if (FOREGROUND_PROMPT_KEYS.includes(field)) return 'zh-CN';
  return undefined;
}
