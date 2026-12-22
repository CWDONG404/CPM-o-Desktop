/**
 * 系统提示词的「全部段落」清单（纯数据、零依赖、前后端共用）：设置 › 系统提示词按它逐段出编辑行，core 按它从配置面取值拼装。
 *
 * 2026-10-16 同事反馈「没有把所有 prompt 都放出来，只放出来一部分（比如委派部分）」：此前只有任务提示词 / 委派纪律 /
 * brain.systemPrompt 三段可改，委派协议、工具路由、搜索 / 进度纪律、评测档位提示词、后台编排 / 委派协议、子任务提示词、
 * 委派路由器提示词都写死在代码里。现在每一段都是一个配置键（默认值 = 原来的代码常量），设置页一段一行、可改可恢复默认。
 *
 * 前台（interaction 面）每段按提示词语种的 base 各一个键：中文 = 段名，English = 段名 + En（与 taskPrompt / taskPromptEn 同规则）；
 * 自定义语种只能改任务提示词 / 委派纪律，其余段沿用 base 内置语种。
 */
import type { PromptLanguageBase } from './prompt-language';

/** 前台各段出现在拼装结果里的条件（设置页按它给每行一句说明）。 */
export type ForegroundSegmentCondition =
  /** 语音模型有工具面的 O5 方言、日常（full）档位、且不是评测桥覆盖任务提示词的会话。 */
  | 'o5-full'
  /** 总是（屏蔽后台的评测档位用各自的任务提示词）。 */
  | 'always'
  /** 日常（full）档位。 */
  | 'full'
  /** 启用了 delegate_task。 */
  | 'delegate'
  /** 启用了 delegate_task 且 o5-adapter.queryTaskProgressEnabled 打开。 */
  | 'delegate-query'
  /** 启用了 web_search。 */
  | 'web-search'
  /** 启用了 show_card。 */
  | 'show-card'
  /** 启用了对应工具（工具路由逐工具一句）。 */
  | 'tool'
  /** 启用了热注册 / 任务模型投影到前台的扩展工具。 */
  | 'dynamic-tools'
  /** frontend-only 评测档位。 */
  | 'frontend-only'
  /** duplex-only 评测档位。 */
  | 'duplex-only'
  /** 屏蔽后台的评测档位（frontend-only / duplex-only）且启用了 show_card。 */
  | 'backend-off-show-card';

/** 设置页分组：语音模型提示词（按拼装顺序）/ 工具路由 / 评测档位。 */
export type ForegroundSegmentGroup = 'voice' | 'tools' | 'profiles';

export interface ForegroundPromptSegment {
  /** 段名（= 中文配置键）。 */
  id: string;
  group: ForegroundSegmentGroup;
  condition: ForegroundSegmentCondition;
  /** 工具路由行对应的工具名（condition = 'tool'）。 */
  tool?: string;
}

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
  // 浏览器伴读的三个工具（page_read / page_highlight / page_tour）共用一句路由，挂在 page_read 上
  page_read: 'toolHintReadingCompanion',
};

/**
 * 前台 task 段的全部可编辑段，按拼装顺序（评测档位那三段除外）：
 * 双工协议 → 任务提示词 → [会话运行时上下文（运行时现拼，不可编辑）] → 委派纪律 → 进度查询纪律 → 搜索纪律 → 工具路由（标题 + 逐工具 + 扩展工具）
 * → [会话切换记忆段（运行时现拼）] → 委派协议 → 语气风格 → 结构化卡片 → 进度纪律 → 多任务委派纪律。
 */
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

/** 回填口播指令（interaction 面；各语种共用一个键，English 会话在它还是中文默认时自动换英文默认）。 */
export const BACKFILL_SPEAK_DIRECTIVE_KEY = 'backfillSpeakDirective';

/**
 * 后台（任务模型）提示词：brain 面 system 段的各部分（按拼装顺序）+ 子任务提示词；委派路由器的判定提示词在 brain-router 面。
 * system 段 = systemPrompt + 编排协议（本任务有 run_subtask 用 orchestrationProtocol，否则 orchestrationProtocolNoSubtasks）
 * + 前台委派协议（仅前台委派来的任务），各段之间换行。
 */
export const BACKGROUND_PROMPT_FIELDS: ReadonlyArray<{ namespace: string; key: string }> = [
  { namespace: 'brain', key: 'systemPrompt' },
  { namespace: 'brain', key: 'orchestrationProtocol' },
  { namespace: 'brain', key: 'orchestrationProtocolNoSubtasks' },
  { namespace: 'brain', key: 'delegationProtocol' },
  { namespace: 'brain', key: 'subtaskSystemPrompt' },
  { namespace: 'brain-router', key: 'systemPrompt' },
];
