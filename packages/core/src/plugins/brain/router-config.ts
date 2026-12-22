/**
 * brain-router 配置面 —— 委派路由器（interaction-bridge/delegation-router.ts）的开关与参数。
 *
 * 路由器做什么：前台 delegate_task(message) 到达、而本会话已有后台任务（或待回答的后台提问）时，
 * 判定这句话是 追加到哪个任务 / 另开并行任务 / 回答后台提问 / 取消 / 查进度。
 * 三种模式（mode）：hybrid（默认）先跑规则引擎（router-rules.ts），把握够就直接采用、拿不准再调判定模型；
 * llm 每句都调判定模型；rules 纯规则、不需要模型。模型失败 / 超时一律回落规则。
 * 判定模型的端点 / 密钥 / 模型名可单独配（baseUrl / apiKey / model），留空继承任务模型（brain）——
 * 开源项目的中性默认：不预设任何具体的服务或模型。
 * 关闭（enabled=false）= 完全回到旧行为：一律追加到本会话最新的活任务，追加被拒才新建。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { ROUTER_SYSTEM_PROMPT } from './router-prompt';

/** 配置 namespace（设置「模型与端点」组 › 更多模型能力 › 任务分派判定，整面在二级「高级设置」弹窗）。 */
export const BRAIN_ROUTER_NAMESPACE = 'brain-router';

/** 路由模式：hybrid = 规则有把握直接用、拿不准再问模型；llm = 每句问模型；rules = 纯规则。 */
export const BRAIN_ROUTER_MODES = ['hybrid', 'llm', 'rules'] as const;
export type BrainRouterMode = (typeof BRAIN_ROUTER_MODES)[number];

/** 判定模型 API Key 的环境变量（设置页 / 配置文件都没填时取它；再没有才看要不要继承任务模型的 key）。 */
export const ENV_BRAIN_ROUTER_API_KEY = 'BRAIN_ROUTER_API_KEY';

/**
 * 判定调用默认超时：前台调用本来就开着等回填，但判定拖久了用户会觉得慢。默认继承任务模型，可能是思考型大模型
 * （实测 glm-5.2 关思考后约 2–3s），所以留到 5s；另配了快的小模型（如 9B 级、关思考 P95 ≈1s）时可收到 2s 左右。
 */
export const BRAIN_ROUTER_DEFAULT_TIMEOUT_MS = 5_000;
/** 每会话并行后台任务上限（超限时「另开」降级为追加到最新任务）。 */
export const BRAIN_ROUTER_DEFAULT_MAX_PARALLEL = 3;

/**
 * 两个端点是否同源（协议 + 主机 + 端口）：判定端点和任务模型端点同源时才继承任务模型的 API Key——
 * 单独填了别家的判定端点却没填 key，绝不把任务模型的密钥发过去。地址解析不了时按去掉尾部斜杠后逐字相等判。
 */
export function sameOrigin(a: string, b: string): boolean {
  try {
    const left = new URL(a.trim());
    const right = new URL(b.trim());
    return left.protocol === right.protocol && left.host === right.host;
  } catch {
    return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '');
  }
}

export const brainRouterConfigSpec = defineConfigSpec({
  namespace: BRAIN_ROUTER_NAMESPACE,
  label: '委派路由器',
  description:
    '语音模型把用户的话交给后台（delegate_task）而本会话已有后台任务时，判定这句话是追加到某个任务、另开并行任务、' +
    '回答后台的提问、取消任务还是查进度。默认混合模式：规则有把握直接判、拿不准再问判定模型（端点、密钥、模型名留空即用任务模型的）；' +
    '关闭即回到「一律追加到最新任务」的旧行为。',
  schema: z.object({
    /** 显式声明 enabled 以携带自定义说明（关闭 = 完全回到旧行为，不是「委派停用」）。 */
    enabled: z.boolean(),
    mode: z.enum(BRAIN_ROUTER_MODES),
    baseUrl: z.string(),
    apiKey: z.string(),
    model: z.string(),
    disableThinking: z.boolean(),
    timeoutMs: z.number().int().min(200).max(30_000),
    maxParallelTasks: z.number().int().min(1).max(8),
    /** 判定提示词（2026-10-16 起开放编辑；留空 = 用默认）。 */
    systemPrompt: z.string(),
  }),
  defaults: {
    enabled: true,
    mode: 'hybrid' as BrainRouterMode,
    baseUrl: '',
    apiKey: '',
    model: '',
    disableThinking: true,
    timeoutMs: BRAIN_ROUTER_DEFAULT_TIMEOUT_MS,
    maxParallelTasks: BRAIN_ROUTER_DEFAULT_MAX_PARALLEL,
    systemPrompt: ROUTER_SYSTEM_PROMPT,
  },
  uiHints: {
    enabled: {
      label: '启用委派路由器',
      help:
        '开启后，同一会话里不同的新需求会并行处理，口头回答后台的提问、口头取消、催进度都即时生效。' +
        '关闭 = 回到旧行为：本会话有后台任务时一律追加到最新任务（口头回答要等提问超时后才被读到）。变更立即生效。',
      tier: 'common',
    },
    mode: {
      label: '路由模式',
      help:
        'hybrid（默认）：先按规则判，规则有把握的（取消 / 查进度 / 命中提问选项 / 「改成…」「那…呢」/ 带「顺便」「另外」的无关新需求等）' +
        '直接采用、不调模型（0ms），拿不准再调判定模型，模型失败或超时回落规则。' +
        'llm：每句都调判定模型（失败 / 超时回落规则）。' +
        'rules：纯规则，不需要模型——适合没有快模型、或要求零时延的部署；规则只认常见中文说法，同义改写、不带标记的新需求会按追加处理。' +
        '每次判定都在任务的过程消息里记一笔是规则判的还是模型判的。变更立即生效。',
      tier: 'common',
    },
    baseUrl: {
      label: '判定模型端点',
      help:
        '路由判定用的基地址（OpenAI 兼容 /chat/completions；模型名 claude-* 时走 Anthropic Messages）；留空 = 用任务模型的端点。' +
        '填了与任务模型不同源的地址时，不会把任务模型的 API Key 发过去——请在「判定模型 API Key」单独填。',
      tier: 'advanced',
    },
    apiKey: {
      label: '判定模型 API Key',
      help:
        '明文存本地 SQLite（单机库）；留空回退环境变量 BRAIN_ROUTER_API_KEY，再没有时：判定端点与任务模型端点同源（含判定端点留空）' +
        '就用任务模型的 Key，不同源则判定模型视为不可用、按规则判。端点不需要鉴权时随便填一个非空值即可。',
      tier: 'advanced',
      secret: true,
    },
    model: {
      label: '判定模型',
      help:
        '路由判定用的模型名；留空 = 用任务模型同一个模型。判定只输出一行 JSON（temperature 0、最多 256 token、整个请求控制在 4096 上下文内），' +
        '建议填一个快的小模型（9B 级、关思考即可）。思考型模型可能来不及在超时内给出结果（会回落规则判定，不影响正确性）。',
      tier: 'advanced',
    },
    disableThinking: {
      label: '判定时关闭思考',
      help:
        '判定只要一行 JSON，思考型模型先想再答会拖到秒级以上。开启（默认）后按模型带上常见的关思考参数' +
        '（GLM 系 thinking:{type:"disabled"}；Qwen 系 enable_thinking:false 与 chat_template_kwargs.enable_thinking:false 一起带，' +
        '自部署 vLLM / SGLang 只认后者）；端点不认这个参数（400 / 422）时自动去掉重发，' +
        '报错点名了它或去掉后重发成功才对当前端点与模型记住（换端点或模型复位）。实测 glm-5.2 关思考后判定时延约减半。',
      tier: 'advanced',
    },
    timeoutMs: {
      label: '判定超时（ms）',
      help:
        '一次判定最多等多久（默认 5000，留给继承来的大模型）；超时或输出不合法时回落规则判定。' +
        '另配了快的小模型（9B 级、关思考）可收到 2000 左右；思考型模型请开「判定时关闭思考」。rules 模式不调模型，此项不生效。',
      tier: 'advanced',
    },
    systemPrompt: {
      label: '判定提示词',
      help:
        '问判定模型时的 system 提示词：五种判定（append / new / answer / cancel / query）与判定规则。判定模型必须只输出一行 JSON' +
        '（route / taskId / promptId / reason 字段），改了输出格式会解析失败、一律回落规则引擎。整个判定请求要放进 4096 上下文，别写太长。' +
        '留空 = 用默认。变更对下一次判定生效。',
      tier: 'advanced',
    },
    maxParallelTasks: {
      label: '每会话并行任务上限',
      help: '同一语音会话最多同时跑几个后台任务；已到上限时「另开新任务」降级为追加到最新任务。',
      tier: 'advanced',
    },
  },
});

/** 路由器配置（随 brain 装配：注册 namespace + 种子默认值，热生效）。 */
export class BrainRouterSettings extends ConfigurablePlugin<typeof brainRouterConfigSpec.schema> {
  constructor(ctx: Context) {
    super(ctx, brainRouterConfigSpec);
  }
}
