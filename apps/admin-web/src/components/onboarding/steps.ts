/**
 * 引导向导的步骤定义（纯数据 + 纯函数，无 React 依赖；向导页 / 步骤栏 / 单测共用）。
 *
 * 全量顺序（ONBOARDING_STEPS）：欢迎 → 接入模型（分岔）→ 语音模型 → 任务模型 → 语音转写 → Embedding → 偏好 → 外观与配色 → 完成。
 * 「接入模型」是分岔步：推荐「用账户接入」（由账户提供方代管前台 / 后台模型，见 ext/account），
 * 次要「自己配置模型（进阶）」走原来的语音模型 / 任务模型两步。实际出现在步骤栏里的是按分岔算出来的一组（onboardingFlowSteps）：
 *
 * - 没装账户提供方、或后端用不了它：没有分岔步，与改造前逐步一致（欢迎 → 语音模型 → 任务模型 → …）；
 * - 账户可用、走「用账户接入」（缺省，含还没选的时候）：接入模型 → 语音转写 → …（语音模型 / 任务模型两步不出现）；
 * - 账户可用、选了「自己配置（进阶）」（URL `track=custom`）：接入模型 → 语音模型 → 任务模型 → 语音转写 → …。
 *
 * 接入模型与语音模型 / 任务模型是必需项（缺了不能开始会话 / 不能委派），其余可跳过；
 * 配置步骤只暴露该 namespace 里「开箱必须填」的几个字段（other 字段留给设置页），
 * precheckKey(s) 与就绪清单（setupModel.SETUP_ESSENTIALS）的体检 key 对齐，步骤栏据此画状态小图标（接入模型取两项里更差的那个）。
 *
 * 文案（标题 / 副标题 / 说明）不写在定义里：ONBOARDING_STEPS 只留纯数据，组件层用 onboardingSteps(m.onboarding, steps)
 * 把当前语言的文案拼上去（m.onboarding.steps.<key>），切换语言即时生效。
 *
 * 当前步记在 URL `?step=<key>`（欢迎页不写），分岔记在 `?track=custom`（缺省 = 走账户，不写）：外观步点选风格 / 配色会整页重载
 * （location.reload() / 桌面壳「导航到当前地址」都保留查询串），重载后按同一个 key 回到同一步；用 key 不用下标，插步骤 / 分岔都不会错位
 * （旧的 `?step=<n>` 仍然认，按改造前的 8 步顺序解释）。
 */
import type { Messages } from '../../i18n/messages';
import type { SetupRowState } from '../setup/setupModel';

/** 「onboarding」面文案（当前语言整包里的 m.onboarding）。 */
export type OnboardingMessages = Messages['onboarding'];

export type OnboardingStepKey = 'welcome' | 'models' | 'voice' | 'brain' | 'asr' | 'embedding' | 'preferences' | 'appearance' | 'finish';

/**
 * 步骤形态：welcome / finish 是说明页；models = 接入模型分岔（用账户接入 / 自己配置）；config 走通用配置步骤容器；
 * preferences = 唤醒词表单 + 权限档位卡；appearance = 设置 › 外观的面板本体（界面风格两档 + 配色网格，点选即写配置并整页重载；
 * 不走 ConfigForm，也没有体检项）。
 */
export type OnboardingStepKind = 'welcome' | 'models' | 'config' | 'preferences' | 'appearance' | 'finish';

/** 接入模型的分岔：account = 用账户提供方接入（缺省）；custom = 自己配置模型（进阶，走语音模型 / 任务模型两步）。 */
export type OnboardingTrack = 'account' | 'custom';

/** 步骤定义（纯数据，与语言无关）。 */
export interface OnboardingStepDef {
  key: OnboardingStepKey;
  kind: OnboardingStepKind;
  /** 配置步骤对应的 namespace（说明页 / 分岔步没有）。 */
  namespace?: string;
  /** 配置步骤只渲染的字段（按此顺序平铺）。 */
  only?: readonly string[];
  /** 可跳过（必需步骤为 false；说明页恒为 true）。 */
  optional: boolean;
  /** 对应体检项 key（步骤栏状态小图标）；说明页没有。 */
  precheckKey?: string;
  /** 一步对应多个体检项（接入模型 = 语音模型 + 任务模型）：取最差的那个。 */
  precheckKeys?: readonly string[];
  /** 只在「自己配置（进阶）」分岔里出现（以及没有账户提供方时的原流程）。 */
  branch?: 'custom';
}

/** 步骤文案（当前语言）。 */
export interface OnboardingStepText {
  /** 步骤栏标题。 */
  title: string;
  /** 步骤栏一句话副标题。 */
  brief: string;
  /** 内容卡顶部的说明（它是什么 / 不配会怎样）；说明页为空串。 */
  intro: string;
}

/** 定义 + 文案：组件层拿到的步骤（由 onboardingSteps 生成）。 */
export interface OnboardingStep extends OnboardingStepDef, OnboardingStepText {}

export const ONBOARDING_STEPS: readonly OnboardingStepDef[] = [
  { key: 'welcome', kind: 'welcome', optional: true },
  // 接入模型（分岔）：用账户接入一步把前台 / 后台都接上；体检看语音模型与任务模型两项
  { key: 'models', kind: 'models', optional: false, precheckKeys: ['o5-adapter', 'brain'] },
  {
    key: 'voice',
    kind: 'config',
    namespace: 'o5-adapter',
    only: ['backendWsUrl', 'backendToken', 'dialect', 'ttsPromptAudioPath'],
    optional: false,
    precheckKey: 'o5-adapter',
    branch: 'custom',
  },
  { key: 'brain', kind: 'config', namespace: 'brain', only: ['endpoint', 'model', 'apiKey'], optional: false, precheckKey: 'brain', branch: 'custom' },
  // 语音转写：本机方式只露「本机模型」，外部方式露协议 / 端点 / 模型 / Key（按 provider 联动显示）
  {
    key: 'asr',
    kind: 'config',
    namespace: 'asr',
    only: ['enabled', 'provider', 'localModel', 'remoteProvider', 'endpoint', 'model', 'apiKey'],
    optional: true,
    precheckKey: 'asr',
  },
  // Embedding：本机方式只露「本机模型」，外部方式露端点 / Key / 模型（按 embeddingProvider 联动显示）；本机模型卡挂在表单下方
  {
    key: 'embedding',
    kind: 'config',
    namespace: 'search',
    only: ['embeddingProvider', 'localModel', 'embeddingEndpoint', 'embeddingApiKey', 'embeddingModel'],
    optional: true,
    precheckKey: 'embedding',
  },
  { key: 'preferences', kind: 'preferences', namespace: 'perception', only: ['kwsEnabled', 'keywords'], optional: true, precheckKey: 'perception-kws' },
  { key: 'appearance', kind: 'appearance', optional: true },
  { key: 'finish', kind: 'finish', optional: true },
];

export const ONBOARDING_STEP_COUNT = ONBOARDING_STEPS.length;

/** 改造前的 8 步顺序：旧链接 `?step=<n>` 按它解释（n 是那时的下标）。 */
export const LEGACY_STEP_ORDER: readonly OnboardingStepKey[] = ['welcome', 'voice', 'brain', 'asr', 'embedding', 'preferences', 'appearance', 'finish'];

/** 只在「自己配置（进阶）」分岔里出现的两步（旧链接 `?step=voice` 据此推断分岔）。 */
export const CUSTOM_BRANCH_KEYS: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((step) => step.branch === 'custom').map((step) => step.key);

export interface OnboardingFlow {
  /** 账户提供方装上且可用（见 ext/account）。false = 原流程（没有分岔步）。 */
  accountAvailable: boolean;
  track: OnboardingTrack;
}

/**
 * 按分岔算出这一次实际走的步骤（顺序同 ONBOARDING_STEPS）：
 * 没有账户 → 去掉分岔步（与改造前一致）；账户 + 进阶 → 全量；账户 + 登录（缺省）→ 去掉语音模型 / 任务模型两步。
 */
export function onboardingFlowSteps(flow: OnboardingFlow): readonly OnboardingStepDef[] {
  return ONBOARDING_STEPS.filter((step) => {
    if (step.kind === 'models') return flow.accountAvailable;
    if (step.branch === 'custom') return !flow.accountAvailable || flow.track === 'custom';
    return true;
  });
}

/** 步骤定义 + 当前语言文案（说明页没有 intro → 空串）。顺序、下标与传入的 defs（缺省全量）一一对应。 */
export function onboardingSteps(m: OnboardingMessages, defs: readonly OnboardingStepDef[] = ONBOARDING_STEPS): readonly OnboardingStep[] {
  return defs.map((def) => {
    const text = m.steps[def.key];
    return { ...def, title: text.title, brief: text.brief, intro: 'intro' in text ? text.intro : '' };
  });
}

/** 记当前步的查询参数名（`/onboarding?step=appearance`）。 */
export const STEP_QUERY = 'step';
/** 记分岔的查询参数名（`?track=custom`；走账户是缺省，不写）。 */
export const TRACK_QUERY = 'track';

function isStepKey(value: string): value is OnboardingStepKey {
  return ONBOARDING_STEPS.some((step) => step.key === value);
}

/** `?step=` 原文 → 步骤 key：认 key（大小写 / 首尾空白不敏感）与改造前 8 步的整数下标；其余（空 / 未知 / 非整数 / 越界）→ null。 */
export function stepKeyOf(raw: string | null | undefined): OnboardingStepKey | null {
  if (raw === null || raw === undefined || raw.trim() === '') return null;
  const text = raw.trim();
  const lower = text.toLowerCase();
  if (isStepKey(lower)) return lower;
  if (!/^\d+$/.test(text)) return null;
  return LEGACY_STEP_ORDER[Number(text)] ?? null;
}

/**
 * `?track=` → 分岔：`custom` 即进阶、`account` 即用账户；没写时若 `?step=` 落在进阶两步（旧链接 `?step=voice` / `?step=1`）按进阶，其余走账户（缺省）。
 */
export function parseTrack(rawTrack: string | null | undefined, rawStep?: string | null): OnboardingTrack {
  const track = rawTrack?.trim().toLowerCase();
  if (track === 'custom') return 'custom';
  if (track === 'account') return 'account';
  const key = stepKeyOf(rawStep);
  return key !== null && CUSTOM_BRANCH_KEYS.includes(key) ? 'custom' : 'account';
}

/**
 * `?step=` 解析成这组步骤里的下标：key 在组里 → 它的下标；不在组里时就近落位（没有账户时的 `models` → 语音模型；
 * 走账户时的 `voice` / `brain` → 接入模型），其余（空 / 未知 / 越界）回落到 0（欢迎页）。
 */
export function parseStepIndex(raw: string | null | undefined, steps: readonly Pick<OnboardingStepDef, 'key'>[] = ONBOARDING_STEPS): number {
  const key = stepKeyOf(raw);
  if (key === null) return 0;
  const direct = steps.findIndex((step) => step.key === key);
  if (direct >= 0) return direct;
  const fallback: OnboardingStepKey | undefined = key === 'models' ? 'voice' : CUSTOM_BRANCH_KEYS.includes(key) ? 'models' : undefined;
  const near = fallback !== undefined ? steps.findIndex((step) => step.key === fallback) : -1;
  return near >= 0 ? near : 0;
}

/** 第 index 步写进 URL 的值：欢迎页（及越界）不写 → null（删掉参数），其余写步骤 key。 */
export function stepQueryValue(index: number, steps: readonly Pick<OnboardingStepDef, 'key'>[] = ONBOARDING_STEPS): string | null {
  if (!Number.isInteger(index) || index <= 0) return null;
  return steps[index]?.key ?? null;
}

/**
 * 换到第 index 步后的查询串（向导页 goTo 与单测共用）：先夹到 0..N-1，只改 step，其余参数（restart / track / lang …）原样保留。
 * 这就是「整页重载后还在这一步」的全部机制——状态只在 URL 里，不进 store / localStorage，所以也不会被当成「引导已完成」。
 */
export function withStepQuery(previous: URLSearchParams | string, index: number, steps: readonly Pick<OnboardingStepDef, 'key'>[] = ONBOARDING_STEPS): URLSearchParams {
  const clamped = Math.max(0, Math.min(steps.length - 1, Math.trunc(index)));
  const draft = new URLSearchParams(previous);
  const value = stepQueryValue(clamped, steps);
  if (value === null) draft.delete(STEP_QUERY);
  else draft.set(STEP_QUERY, value);
  return draft;
}

/**
 * 换分岔并跳到某一步（key）的查询串：track=custom 写进 URL，account（缺省）删掉；步骤按换分岔后的那组定位（欢迎页不写）。其余参数原样保留。
 */
export function withTrackQuery(previous: URLSearchParams | string, track: OnboardingTrack, key: OnboardingStepKey, accountAvailable = true): URLSearchParams {
  const draft = new URLSearchParams(previous);
  if (track === 'custom') draft.set(TRACK_QUERY, 'custom');
  else draft.delete(TRACK_QUERY);
  const steps = onboardingFlowSteps({ accountAvailable, track });
  return withStepQuery(draft, parseStepIndex(key, steps), steps);
}

/** 走到这一步就算引导完成（写 cpm-onboarding.done）：只有完成页。外观步点选后整页重载回到外观步，不算完成。 */
export function completesOnboarding(step: Pick<OnboardingStepDef, 'kind'>): boolean {
  return step.kind === 'finish';
}

/** 越界安全地取步骤（越界 / 解析失败时回到欢迎页）；不传 steps 时用纯数据全量定义，传 onboardingSteps(m, …) 的结果则带文案。 */
export function stepAt<T extends OnboardingStepDef = OnboardingStepDef>(index: number, steps: readonly T[] = ONBOARDING_STEPS as readonly T[]): T {
  return steps[index] ?? (steps[0] as T);
}

export function stepIndexOf(key: OnboardingStepKey, steps: readonly Pick<OnboardingStepDef, 'key'>[] = ONBOARDING_STEPS): number {
  return steps.findIndex((step) => step.key === key);
}

/** 多个体检状态里「更差」的那个：fail > warn > unknown > off > ok。 */
const STATE_RANK: Record<SetupRowState, number> = { ok: 0, off: 1, unknown: 2, warn: 3, fail: 4 };

/** 步骤对应的体检状态（按 precheckKey / precheckKeys 从清单行里取，多项取最差；说明页 / 一项都没返回 → undefined）。 */
export function stepStateFor(step: Pick<OnboardingStepDef, 'precheckKey' | 'precheckKeys'>, rows: ReadonlyArray<{ key: string; state: SetupRowState }>): SetupRowState | undefined {
  const keys = step.precheckKeys ?? (step.precheckKey !== undefined ? [step.precheckKey] : []);
  let worst: SetupRowState | undefined;
  for (const key of keys) {
    const state = rows.find((row) => row.key === key)?.state;
    if (state !== undefined && (worst === undefined || STATE_RANK[state] > STATE_RANK[worst])) worst = state;
  }
  return worst;
}

/** 必需步骤（缺了不能开始会话）的 key 列表（全量定义里；实际出现哪几个看分岔）。 */
export const REQUIRED_STEP_KEYS: readonly OnboardingStepKey[] = ONBOARDING_STEPS.filter((step) => !step.optional).map((step) => step.key);
