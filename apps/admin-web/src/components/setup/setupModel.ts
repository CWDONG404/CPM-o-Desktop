/**
 * 就绪清单模型（纯函数，无 React 依赖；设置弹窗模型组清单卡 / 引导收尾页 / 开始页必需项提示 / 单测共用）。
 *
 * 清单只挑「最影响体验」的几项，按新用户的优先级排：语音模型与任务模型是必需项（缺了不能开始 / 不能委派），
 * 其余是推荐项（缺了功能降级）；另有只在出问题时才追加的提醒行（提示词可能已过期，见 PROMPT_FRESHNESS_ADVISORY）。每行的状态与处置入口来自体检接口（/health/precheck）：
 * status 给红绿灯、off 标记「配置关闭」（按「未开启」呈现）、action 给跳转；旧服务端没有 action 时用本地兜底深链。
 *
 * 文案不在这里写死：SETUP_ESSENTIALS 只留纯数据（key / required / fallbackHref / 文案键），
 * 标题、说明、状态词、摘要都由调用方把当前语言的文案包（m.setup / m.common）显式传进来，纯函数不碰 hook。
 * 语音模型行按前台运行协议换标题 / 说明：dialect=gpt-live 时用 m.setup.o5AdapterGptLive（「语音模型（GPT-Live）」），其余仍是「语音模型（MiniCPM-o 5.5）」。
 */
import type { Messages } from '../../i18n/messages';
import type { AgentCliStatus, HealthPrecheckItem, StalePromptFinding } from '../../types/api';
import { isGptLiveDialect } from '../settings/models/voiceProviders';
import { pageSettingsHref } from '../settings/pageHomes';

/** 「setup」面文案（当前语言整包里的 m.setup）。 */
export type SetupMessages = Messages['setup'];
/** 体检项文案键（setup.essentials 下的键）。 */
export type SetupEssentialMessageKey = keyof SetupMessages['essentials'];

export interface SetupEssential {
  /** 体检项 key（与 admin-server routes-health 一致）。 */
  key: string;
  /** 标题 / 说明的文案键：m.setup.essentials[messageKey]。 */
  messageKey: SetupEssentialMessageKey;
  /** 必需项：缺了不能开始会话 / 不能委派；推荐项：缺了对应能力降级。 */
  required: boolean;
  /** 旧服务端无 action 字段时的落点。 */
  fallbackHref: string;
}

export const SETUP_ESSENTIALS: readonly SetupEssential[] = [
  { key: 'o5-adapter', messageKey: 'o5Adapter', required: true, fallbackHref: '/settings?ns=o5-adapter&field=backendWsUrl' },
  { key: 'brain', messageKey: 'brain', required: true, fallbackHref: '/settings?ns=brain&field=endpoint' },
  { key: 'asr', messageKey: 'asr', required: false, fallbackHref: '/settings?ns=asr&field=enabled' },
  { key: 'embedding', messageKey: 'embedding', required: false, fallbackHref: '/settings?ns=search&field=localModel' },
  { key: 'perception-kws', messageKey: 'perceptionKws', required: false, fallbackHref: pageSettingsHref('perception', 'kwsEnabled') ?? '/automation' },
  { key: 'executor', messageKey: 'executor', required: false, fallbackHref: pageSettingsHref('agent-runner') ?? '/capabilities?tab=agents' },
];

/**
 * 只在有问题时才出现的提醒行（不占常驻名额）：「提示词可能已过期」——体检 prompt-freshness 项 warn 且带明细时
 * 追加在清单末尾，标题 / 说明 / 按钮走文案包，说明行按明细逐字段拼当前语言的原因。
 */
export const PROMPT_FRESHNESS_ADVISORY: SetupEssential = {
  key: 'prompt-freshness',
  messageKey: 'promptFreshness',
  required: false,
  fallbackHref: '/settings?ns=brain&field=systemPrompt',
};

/** 一条过期明细的原因（当前语言；不含字段名）。 */
export function describeStalePromptReasons(finding: StalePromptFinding, t: SetupMessages['promptFreshness']): string {
  return finding.reasons
    .map((reason) => {
      if (reason.kind === 'runtime-context') return t.runtimeContext;
      if (reason.kind === 'retired-tool') return t.retiredTools(reason.tools.join(t.toolSep));
      return reason.rules.map((rule) => t.legacyRules[rule] ?? rule).join(t.reasonSep);
    })
    .join(t.reasonSep);
}

/** 过期明细 → 一句话（逐字段：字段名 + 原因；来自配置文件的标出来）。 */
export function describeStalePrompts(findings: readonly StalePromptFinding[], t: SetupMessages['promptFreshness']): string {
  return findings
    .map((finding) => {
      const field = (t.fields as Record<string, Record<string, string | undefined> | undefined>)[finding.namespace]?.[finding.key] ?? finding.label;
      const line = t.line(field, describeStalePromptReasons(finding, t));
      return finding.fromFile === true ? t.fromFile(line) : line;
    })
    .join(t.listSep);
}

/** 体检里 prompt-freshness 项给出的过期明细（没有 / 没过期返回空数组）。 */
export function stalePromptFindings(items: readonly HealthPrecheckItem[] | undefined): StalePromptFinding[] {
  const item = items?.find((candidate) => candidate.key === PROMPT_FRESHNESS_ADVISORY.key);
  if (item === undefined || (item.status !== 'warn' && item.status !== 'fail')) return [];
  return item.prompts ?? [];
}

/** 行状态：ok 就绪 / off 配置关闭（推荐项的正常选择，不算问题）/ warn 降级 / fail 缺失 / unknown 体检没返回该项。 */
export type SetupRowState = 'ok' | 'off' | 'warn' | 'fail' | 'unknown';

export interface SetupRow extends SetupEssential {
  /** 用户视角的标题（当前语言）。 */
  title: string;
  /** 一句话说明影响什么体验（清单行副标题，当前语言）。 */
  why: string;
  state: SetupRowState;
  /** 体检 detail 原文（服务端按 Accept-Language 给；unknown 时为本地说明）。 */
  detail: string;
  href: string;
  actionLabel: string;
  /** executor 行：各子智能体 CLI 的检测明细（服务端给了才有；清单行下方逐个列出）。 */
  agents?: AgentCliStatus[];
}

export interface SetupSummary {
  rows: SetupRow[];
  /** 必需项全部 ok：可以开始会话。 */
  readyToStart: boolean;
  /** 需要处理的行（fail / warn）；off 与 unknown 不算。 */
  attention: SetupRow[];
  /** 已就绪行数（state === 'ok'）。 */
  okCount: number;
  total: number;
  /** 体检数据是否已到（false 时 rows 全 unknown）。 */
  loaded: boolean;
}

function rowState(item: HealthPrecheckItem | undefined): SetupRowState {
  if (item === undefined) return 'unknown';
  if (item.off === true) return 'off';
  return item.status;
}

export interface SetupSummaryOptions {
  /** 前台运行协议（o5-adapter.dialect）：gpt-live 时语音模型行写「语音模型（GPT-Live）」；缺省 / 其它按 MiniCPM-o 5.5。 */
  voiceDialect?: string;
}

/** 体检结果 → 清单行（按 SETUP_ESSENTIALS 顺序；items 为 undefined 表示还没加载；文案取自传入的 m.setup）。 */
export function deriveSetupSummary(items: HealthPrecheckItem[] | undefined, m: SetupMessages, options: SetupSummaryOptions = {}): SetupSummary {
  const loaded = items !== undefined;
  const gptLive = isGptLiveDialect(options.voiceDialect);
  const rows: SetupRow[] = SETUP_ESSENTIALS.map((essential) => {
    const item = items?.find((candidate) => candidate.key === essential.key);
    const state = rowState(item);
    const text = gptLive && essential.messageKey === 'o5Adapter' ? m.o5AdapterGptLive : m.essentials[essential.messageKey];
    return {
      ...essential,
      title: text.title,
      why: text.why,
      state,
      detail: item?.detail ?? (loaded ? m.detail.missing : m.detail.loading),
      href: item?.action?.href ?? essential.fallbackHref,
      actionLabel: item?.action?.label ?? m.action[state],
      ...(item?.agents !== undefined ? { agents: item.agents } : {}),
    };
  });
  // 提醒行：提示词可能已过期（只在体检报了且带明细时出现）
  const stale = stalePromptFindings(items);
  if (stale.length > 0) {
    const item = items?.find((candidate) => candidate.key === PROMPT_FRESHNESS_ADVISORY.key);
    const text = m.essentials[PROMPT_FRESHNESS_ADVISORY.messageKey];
    rows.push({
      ...PROMPT_FRESHNESS_ADVISORY,
      title: text.title,
      why: text.why,
      state: item?.status === 'fail' ? 'fail' : 'warn',
      detail: describeStalePrompts(stale, m.promptFreshness),
      href: item?.action?.href ?? PROMPT_FRESHNESS_ADVISORY.fallbackHref,
      actionLabel: m.promptFreshness.action,
    });
  }
  const required = rows.filter((row) => row.required);
  return {
    rows,
    readyToStart: loaded && required.every((row) => row.state === 'ok'),
    attention: rows.filter((row) => row.state === 'fail' || row.state === 'warn'),
    okCount: rows.filter((row) => row.state === 'ok').length,
    total: rows.length,
    loaded,
  };
}

/**
 * 挡住开始的必需项：体检已到、且没就绪的必需行（语音模型 / 任务模型；按清单顺序）。体检还没到时为空——还不知道就不报。
 * 开始页据此出一行「还不能开始：…未就绪 · 去设置」（落点 = 第一条的 href）；全就绪时为空、首页什么都不显示。
 */
export function blockingSetupRows(summary: Pick<SetupSummary, 'rows' | 'loaded'>): SetupRow[] {
  if (!summary.loaded) return [];
  return summary.rows.filter((row) => row.required && row.state !== 'ok');
}

/** 清单一行话摘要（清单卡收起态 / 引导收尾用）。 */
export function describeSetupSummary(summary: SetupSummary, m: SetupMessages): string {
  if (!summary.loaded) return m.summary.checking;
  if (!summary.readyToStart) return m.summary.blocked(blockingSetupRows(summary).map((row) => row.title));
  if (summary.attention.length === 0) return m.summary.ready(summary.okCount, summary.total);
  return m.summary.attention(summary.attention.map((row) => row.title));
}

/** 行状态词（清单行 / 引导步骤栏共用）：ok「已就绪」与 unknown「未知」是清单自己的词，其余走 common.status。 */
export function setupStateLabel(state: SetupRowState, m: Pick<Messages, 'common' | 'setup'>): string {
  switch (state) {
    case 'ok':
      return m.setup.state.ready;
    case 'off':
      return m.common.status.off;
    case 'warn':
      return m.common.status.warn;
    case 'fail':
      return m.common.status.fail;
    case 'unknown':
      return m.setup.state.unknown;
  }
}
