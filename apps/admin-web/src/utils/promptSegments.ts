/**
 * 系统提示词「全部段落」清单的前端镜像（设置 › 系统提示词按它逐段出编辑行）。
 * 规则与 @cpmo/protocol prompt-segments.ts 完全一致（类型从 protocol 来；值与函数在此镜像——admin-web 约定不对 @cpmo/protocol 做运行时依赖，
 * 它编译成 CJS、浏览器加载不了；同 utils/promptLanguages。test/prompt-segments.test.ts 逐条对照 protocol 的值防漂移）。
 */
import type { ForegroundPromptSegment, PromptLanguageBase } from '@cpmo/protocol';

export type { ForegroundPromptSegment, ForegroundSegmentCondition, ForegroundSegmentGroup } from '@cpmo/protocol';

/** 前台工具路由：工具名 → 段名（中文键；English 键加 En）。顺序 = 设置页出场顺序（训练侧工具顺序）。 */
export const FOREGROUND_TOOL_HINT_SEGMENTS: Readonly<Record<string, string>> = {
  show_card: 'toolHintShowCard',
  get_client_location: 'toolHintGetClientLocation',
  get_current_time: 'toolHintGetCurrentTime',
  web_search: 'toolHintWebSearch',
  calculate: 'toolHintCalculate',
  map_search: 'toolHintMapSearch',
  delegate_task: 'toolHintDelegateTask',
  card_event: 'toolHintCardEvent',
  retrieve_memory: 'toolHintRetrieveMemory',
  open_url: 'toolHintOpenUrl',
  take_photo: 'toolHintTakePhoto',
  // 浏览器伴读三个前台工具共用一段路由（代表工具 page_read，与 o5-adapter.readingCompanionEnabled 同口径）
  page_read: 'toolHintReadingCompanion',
};

/** 前台 task 段的全部可编辑段，按拼装顺序（评测档位那三段另算）。 */
export const FOREGROUND_PROMPT_SEGMENTS: readonly ForegroundPromptSegment[] = [
  { id: 'duplexProtocol', group: 'voice', condition: 'o5-full' },
  { id: 'taskPrompt', group: 'voice', condition: 'always' },
  { id: 'delegationContract', group: 'voice', condition: 'delegate' },
  { id: 'queryProgressContract', group: 'voice', condition: 'delegate-query' },
  { id: 'searchContract', group: 'voice', condition: 'web-search' },
  { id: 'toolRoutingTitle', group: 'tools', condition: 'tool' },
  ...Object.entries(FOREGROUND_TOOL_HINT_SEGMENTS).map(([tool, id]) => ({ id, group: 'tools' as const, condition: 'tool' as const, tool })),
  { id: 'dynamicToolsHint', group: 'tools', condition: 'dynamic-tools' },
  { id: 'delegationProtocol', group: 'voice', condition: 'delegate' },
  { id: 'styleGuide', group: 'voice', condition: 'full' },
  { id: 'cardGuide', group: 'voice', condition: 'show-card' },
  { id: 'progressContract', group: 'voice', condition: 'delegate' },
  { id: 'multiTaskContract', group: 'voice', condition: 'delegate' },
  { id: 'localShowCardHint', group: 'profiles', condition: 'backend-off-show-card' },
  { id: 'frontendOnlyTaskPrompt', group: 'profiles', condition: 'frontend-only' },
  { id: 'duplexOnlyTaskPrompt', group: 'profiles', condition: 'duplex-only' },
];

/** 某段在某个内置语种下的配置键（interaction 面）：中文 = 段名，English = 段名 + En。 */
export function foregroundSegmentKey(id: string, base: PromptLanguageBase): string {
  return base === 'en' ? `${id}En` : id;
}

/** 前台全部提示词键（两个内置语种，interaction 面）。 */
export const FOREGROUND_PROMPT_KEYS: readonly string[] = FOREGROUND_PROMPT_SEGMENTS.flatMap((segment) => [
  foregroundSegmentKey(segment.id, 'zh-CN'),
  foregroundSegmentKey(segment.id, 'en'),
]);

/** 回填口播指令（interaction 面；各语种共用一个键）。 */
export const BACKFILL_SPEAK_DIRECTIVE_KEY = 'backfillSpeakDirective';

/** 后台（任务模型）提示词：brain 面 system 段各部分 + 子任务提示词；委派路由器的判定提示词在 brain-router 面。 */
export const BACKGROUND_PROMPT_FIELDS: ReadonlyArray<{ namespace: string; key: string }> = [
  { namespace: 'brain', key: 'systemPrompt' },
  { namespace: 'brain', key: 'orchestrationProtocol' },
  { namespace: 'brain', key: 'orchestrationProtocolNoSubtasks' },
  { namespace: 'brain', key: 'delegationProtocol' },
  { namespace: 'brain', key: 'subtaskSystemPrompt' },
  { namespace: 'brain-router', key: 'systemPrompt' },
];
