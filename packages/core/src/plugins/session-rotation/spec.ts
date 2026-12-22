/**
 * rotation 配置面（namespace 'rotation'，设置页分组「会话与记忆」）。
 *
 * 为什么要有这件事：O5 的上下文（KV）上限写满后不报错而是整段清空（连人设与工具一起丢），会话照常往下走——
 * 纯音频约 27 分钟、开视频约 6 分钟之后模型就在静默失忆。运行时不回报用量，只能 CPM-o Desktop 自己估算，
 * 到阈值时把更早的对话压缩成文本记忆、在自然停顿处切到一条新连接（用户视角仍是同一个会话）。
 *
 * 键名是三方契约（core 插件 / 前端覆盖层 / 生成文档），改键名要同步 7 处（见 research/07 §d）。
 */
import { z } from 'zod';
import { ROTATION_STRATEGIES } from '@cpmo/protocol';
import { defineConfigSpec } from '../../services/configurable';

export const ROTATION_NAMESPACE = 'rotation';

/** 线上 FC 部署的 KV 上限（O5_LLM_CACHE）；single_opt 部署是 8192，要在设置里改小。 */
export const DEFAULT_ROTATION_CONTEXT_TOKENS = 32768;
/** 网关看门狗：audio 40 分钟、video 20 分钟到点直接关会话（时长兜底）。 */
export const DEFAULT_WATCHDOG_AUDIO_SEC = 2400;
export const DEFAULT_WATCHDOG_VIDEO_SEC = 1200;

export const rotationConfigSpec = defineConfigSpec({
  namespace: ROTATION_NAMESPACE,
  label: '会话切换与记忆',
  description:
    '长会话的记忆延续：语音模型的上下文接近上限时，后台把更早的对话整理成文本记忆，在自然停顿处切到一条新的语音连接，' +
    '新连接开口前就带着这段记忆、最近几句原话和仍在进行的后台任务。用户看到的仍是同一个会话，只在切换瞬间有 1–3 秒「正在延续记忆」。' +
    '不开启时上下文写满后模型会无声地忘掉前面的一切（含人设与工具）。',
  schema: z.object({
    enabled: z.boolean(),
    strategy: z.enum(ROTATION_STRATEGIES),
    contextTokens: z.number().int().min(2048),
    triggerRatio: z.number().min(0.3).max(0.98),
    forceRatio: z.number().min(0.5).max(0.99),
    watchdogAudioSec: z.number().int().positive(),
    watchdogVideoSec: z.number().int().positive(),
    memoryMaxChars: z.number().int().min(100).max(3000),
    deltaMaxChars: z.number().int().min(0).max(3000),
    idleMs: z.number().int().min(0),
    maxWaitBoundarySec: z.number().int().min(0),
    forceWaitSec: z.number().int().min(0),
    waitDelegations: z.boolean(),
    compressModel: z.string(),
    compressEndpoint: z.string(),
    compressApiKey: z.string(),
    estimatorAudioTokPerSec: z.number().positive(),
    estimatorVideoTokPerSec: z.number().positive(),
    estimatorSpeakTokPerSec: z.number().min(0),
    estimatorZhCharsPerToken: z.number().positive(),
    selectorTimeAlpha: z.number().min(0).max(1),
    selectorProbeSec: z.number().int().positive(),
    showUsageMeter: z.boolean(),
  }),
  defaults: {
    enabled: false,
    strategy: 'text' as const,
    contextTokens: DEFAULT_ROTATION_CONTEXT_TOKENS,
    triggerRatio: 0.8,
    forceRatio: 0.92,
    watchdogAudioSec: DEFAULT_WATCHDOG_AUDIO_SEC,
    watchdogVideoSec: DEFAULT_WATCHDOG_VIDEO_SEC,
    memoryMaxChars: 600,
    deltaMaxChars: 400,
    idleMs: 1200,
    maxWaitBoundarySec: 30,
    forceWaitSec: 20,
    waitDelegations: true,
    compressModel: '',
    compressEndpoint: '',
    compressApiKey: '',
    estimatorAudioTokPerSec: 20,
    estimatorVideoTokPerSec: 88,
    estimatorSpeakTokPerSec: 3.6,
    estimatorZhCharsPerToken: 1.6,
    selectorTimeAlpha: 0.3,
    selectorProbeSec: 300,
    showUsageMeter: false,
  },
  uiHints: {
    enabled: {
      label: '启用会话切换与记忆延续',
      help:
        '开启后会话接近上下文上限时自动整理记忆并切到新连接（切换瞬间约 1–3 秒）。关闭时长会话写满后模型会无声失忆。' +
        '真机评测通过前默认关闭。',
      tier: 'common',
    },
    strategy: {
      label: '记忆方案',
      help:
        'text＝用后台模型把更早的对话整理成结构化记忆（总览、事件、用户偏好、承诺、未完结话题；数字名字时间按原话保留），默认；' +
        'recent＝不调模型，只把最近几句原话带过去（快、但只记得最近）。切换失败或强制切换时自动退到 recent。',
      tier: 'common',
    },
    contextTokens: {
      label: '上下文上限（token）',
      help: '手动容量上限。运行时取此值与端点实际容量的较小值；有模型用量回报时使用真实位置，并根据增长速度和压缩耗时提前切换。',
      tier: 'advanced',
    },
    triggerRatio: {
      label: '触发阈值',
      help: '估算占用达到该比例开始后台整理记忆，并在下一个自然停顿切换（默认 0.8）。纯音频约 20 分钟、开视频约 4.5 分钟到一次。',
      tier: 'common',
    },
    forceRatio: {
      label: '强制阈值',
      help: '占用达到该比例仍没等到停顿时强制切换，期间显示阻塞提示（默认 0.92）。',
      tier: 'advanced',
    },
    watchdogAudioSec: {
      label: '音频会话时长上限（秒）',
      help: '网关到点会直接关会话，这里作为时长兜底：按时长算的占用率也计入触发（默认 2400＝40 分钟）。',
      tier: 'advanced',
    },
    watchdogVideoSec: {
      label: '视频会话时长上限（秒）',
      help: '同上，视频会话（默认 1200＝20 分钟）。',
      tier: 'advanced',
    },
    memoryMaxChars: {
      label: '记忆块字数上限',
      help: '带进新连接的历史记忆最多多少字（含时间标签等格式，默认 600）。越大越完整，但占新连接的上下文更多，也更可能被模型念出来。',
      tier: 'common',
    },
    deltaMaxChars: {
      label: '最近原文字数上限',
      help: '切换前最后几句对话按原话带过去的字数（默认 400），保证新连接接得上当前话题。',
      tier: 'advanced',
    },
    idleMs: {
      label: '停顿判定（毫秒）',
      help: '用户静默且助手不在说话持续这么久，视为可切换的自然停顿（默认 1200）。',
      tier: 'advanced',
    },
    maxWaitBoundarySec: {
      label: '最长等待停顿（秒）',
      help: '记忆就绪后最多等多久的自然停顿，超过就取下一个可行时机（默认 30）。',
      tier: 'advanced',
    },
    forceWaitSec: {
      label: '强制切换最长等待压缩（秒）',
      help: '到强制阈值时最多再等压缩多久，超过就用 recent 方案立即切（默认 20）。',
      tier: 'advanced',
    },
    waitDelegations: {
      label: '等后台任务结束再切',
      help: '开（默认）：有仍在运行的后台任务时先等它们结束再切换，到强制阈值除外。强制切换时任务继续跑，结论进任务页并写进新连接的任务清单。',
      tier: 'common',
    },
    compressModel: {
      label: '压缩模型（留空＝沿用后台模型）',
      help: '整理记忆用的模型名。留空沿用「后台模型」的设置；填了但端点留空，则在后台模型端点上用该模型。',
      tier: 'advanced',
      visibleWhen: { key: 'strategy', equals: ['text'] },
    },
    compressEndpoint: {
      label: '压缩模型端点（留空＝沿用后台模型）',
      help: 'OpenAI 兼容端点。留空沿用后台模型端点与密钥。',
      tier: 'advanced',
      visibleWhen: { key: 'strategy', equals: ['text'] },
    },
    compressApiKey: {
      label: '压缩模型密钥（留空＝沿用）',
      help: '端点留空或与后台模型同源时沿用后台模型密钥；换了端点才需要单独填。',
      tier: 'advanced',
      secret: true,
      visibleWhen: { key: 'strategy', equals: ['text'] },
    },
    estimatorAudioTokPerSec: {
      label: '估算系数：音频（token/秒）',
      help: '纯音频会话每秒约占多少 token（默认 20，SDK 实测）。宁可高估：写满是无声失忆。',
      tier: 'advanced',
    },
    estimatorVideoTokPerSec: {
      label: '估算系数：视频（token/秒）',
      help: '带视频帧的会话每秒约占多少 token（默认 88，每秒一帧）。',
      tier: 'advanced',
    },
    estimatorSpeakTokPerSec: {
      label: '估算系数：助手口播（token/秒）',
      help: '助手说话时每秒额外占多少 token（默认 3.6）。',
      tier: 'advanced',
    },
    estimatorZhCharsPerToken: {
      label: '估算系数：每 token 中文字数',
      help: '文本按「中文字数 ÷ 该值 + 英文字符 ÷ 4」折算 token（默认 1.6，偏高估）。',
      tier: 'advanced',
    },
    selectorTimeAlpha: {
      label: '记忆挑选：时间覆盖占比',
      help: '记忆预算里留给「时间覆盖补充」的比例（默认 0.3）：先按价值挑事件，再补齐每个时间段至少一条，避免只记得最近。0＝只按价值。',
      tier: 'advanced',
      visibleWhen: { key: 'strategy', equals: ['text'] },
    },
    selectorProbeSec: {
      label: '记忆挑选：时间格宽（秒）',
      help: '时间覆盖按多长一格检查（默认 300＝每 5 分钟至少留一条事件）。',
      tier: 'advanced',
      visibleWhen: { key: 'strategy', equals: ['text'] },
    },
    showUsageMeter: {
      label: '会话舱显示上下文用量',
      help: '在会话舱显示估算的上下文占用（默认关）。',
      tier: 'common',
    },
  },
});

export type RotationConfig = z.infer<typeof rotationConfigSpec.schema>;
