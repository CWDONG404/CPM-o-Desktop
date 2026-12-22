/**
 * 就绪中心模型（纯数据变换，无 React 依赖；抽屉、侧栏状态点、单测共用）。只有两份事实、一处判定：
 * - 体检全量项（/health/precheck，与诊断体检、就绪清单、开始页同一 query）：一项一行，顺序照服务端；
 *   状态 / 标签与诊断体检同口径（precheckItems.rowState / itemLabel），语音模型行按前台协议换标题（GPT-Live）；
 * - 语音链路（store/voiceLink：配置端点 + 当前会话 session.state，侧栏状态点原先的语义）：注在体检的语音模型一行里
 *  （「当前链路：已连接 / 排队中 · 第 2 位 / 空闲」）。链路要人处理（未配置 / 连不上）时这一行至少按「待处理」算；
 *   体检本身正常时，落点换成链路给的深链（出错字段 / TLS 开关 / 端点，voiceLinkSettingsPath）。
 *   体检里没有语音模型项（老服务端 / 该项探针抛错）时单独补一行「语音链路」，只呈现链路。
 * - 与就绪清单同样的就地加工：「提示词可能已过期」按明细拼当前语言的原因；子智能体一行带各 CLI 明细（agents）。
 * 「能不能开始」只认就绪清单的必需项（setupModel：语音模型 / 任务模型），与开始页「还不能开始」同一判定；
 * 链路一时连不上不算「不能开始」，只算待处理。
 */
import type { AccountKeyBlock } from '../../ext/account';
import type { Messages } from '../../i18n/messages';
import type { AgentCliStatus, HealthPrecheckItem } from '../../types/api';
import { voiceLinkLabel, voiceLinkNeedsAttention, voiceLinkSettingsPath, voiceLinkTag, type VoiceLinkInfo } from '../../store/voiceLink';
import { isGptLiveDialect } from '../settings/models/voiceProviders';
import { PROMPT_FRESHNESS_ADVISORY, SETUP_ESSENTIALS, blockingSetupRows, describeStalePrompts, stalePromptFindings, type SetupSummary } from '../setup/setupModel';
import { itemLabel, rowState, type PrecheckRowState } from './precheckItems';

/** 体检里的语音模型项（链路状态注在这一行）。 */
export const VOICE_ROW_KEY = 'o5-adapter';
/** 体检里没有语音模型项时补的那一行。 */
export const VOICE_LINK_ROW_KEY = 'voice-link';

export interface ReadinessRow {
  key: string;
  label: string;
  /** 呈现状态（语音模型一行已并入链路）。 */
  state: PrecheckRowState;
  /** 体检原本给的状态（未并链路）。 */
  checkState: PrecheckRowState;
  /** 一句话状态：体检 detail 原文（服务端按 Accept-Language 给）。 */
  detail: string;
  /** 只有语音模型一行有：当前链路一句。 */
  link?: string;
  /** 链路要人处理（未配置 / 连不上）：链路那一句按告警色呈现。 */
  linkAttention?: boolean;
  /** 必需项（缺了不能开始；同就绪清单 SETUP_ESSENTIALS.required）。 */
  required: boolean;
  /** 「去处理」落点（设置深链 / 观测页）；体检没给就没有按钮。 */
  href?: string;
  actionLabel: string;
  /** 子智能体一行：各 CLI 的检测明细（服务端给了才有）。 */
  agents?: AgentCliStatus[];
}

const SEVERITY: Record<PrecheckRowState, number> = { ok: 0, off: 0, warn: 1, fail: 2 };
const REQUIRED_KEYS: ReadonlySet<string> = new Set(SETUP_ESSENTIALS.filter((essential) => essential.required).map((essential) => essential.key));

/** 当前链路一句（链路短词与对话页头 / 会话舱同一份 voiceLinkTag；没有会话 =「空闲」，配置还没读到 =「未知」）。 */
export function voiceLinkNote(link: VoiceLinkInfo, t: Messages['readiness']['link']): string {
  if (link.state === 'loading') return t.line(t.unknown);
  if (link.state === 'ready') return t.line(t.idle);
  const tag = voiceLinkTag(link.state, link).text;
  return voiceLinkNeedsAttention(link.state) && link.reason !== undefined ? t.lineWithReason(tag, link.reason) : t.line(tag);
}

export interface ReadinessRowsOptions {
  /** 当前语音链路；不给则语音模型行不注链路。 */
  link?: VoiceLinkInfo;
  /** 前台运行协议（o5-adapter.dialect）：gpt-live 时语音模型行写「语音模型（GPT-Live）」。 */
  voiceDialect?: string;
}

/** 一项体检 → 一行（未并链路）。 */
function baseRow(item: HealthPrecheckItem, items: readonly HealthPrecheckItem[], m: Messages, voiceDialect: string | undefined): ReadinessRow {
  const checkState = rowState(item);
  const row: ReadinessRow = {
    key: item.key,
    label: item.key === VOICE_ROW_KEY && isGptLiveDialect(voiceDialect) ? m.setup.o5AdapterGptLive.title : itemLabel(m, item),
    state: checkState,
    checkState,
    detail: item.detail,
    required: REQUIRED_KEYS.has(item.key),
    ...(item.action?.href !== undefined ? { href: item.action.href } : {}),
    actionLabel: item.action?.label ?? m.readiness.goHandle,
    ...(item.agents !== undefined ? { agents: item.agents } : {}),
  };
  // 「提示词可能已过期」：原因按明细拼当前语言（服务端原文只有中 / 英），按钮同就绪清单
  const stale = item.key === PROMPT_FRESHNESS_ADVISORY.key ? stalePromptFindings(items) : [];
  if (stale.length === 0) return row;
  return { ...row, detail: describeStalePrompts(stale, m.setup.promptFreshness), href: row.href ?? PROMPT_FRESHNESS_ADVISORY.fallbackHref, actionLabel: m.setup.promptFreshness.action };
}

/** 语音模型一行并入当前链路（别的行原样返回）。 */
function withLink(row: ReadinessRow, link: VoiceLinkInfo | undefined, m: Messages): ReadinessRow {
  if (row.key !== VOICE_ROW_KEY || link === undefined) return row;
  const note = voiceLinkNote(link, m.readiness.link);
  if (!voiceLinkNeedsAttention(link.state)) return { ...row, link: note };
  if (row.checkState !== 'ok') return { ...row, link: note, linkAttention: true, state: SEVERITY[row.checkState] >= SEVERITY.warn ? row.checkState : 'warn' };
  // 体检正常、链路出了问题（连不上 / 服务端指明某项配置用不了）：按待处理呈现，落点换成链路给的
  return { ...row, link: note, linkAttention: true, state: 'warn', href: voiceLinkSettingsPath(link), actionLabel: m.readiness.goHandle };
}

/** 体检里没有语音模型项时补的「语音链路」一行（链路状态还不知道时不补）。 */
function voiceLinkOnlyRow(link: VoiceLinkInfo, m: Messages): ReadinessRow | undefined {
  if (link.state === 'loading') return undefined;
  const attention = voiceLinkNeedsAttention(link.state);
  const state = attention ? 'warn' : 'ok';
  return {
    key: VOICE_LINK_ROW_KEY,
    label: m.readiness.link.title,
    state,
    checkState: state,
    detail: voiceLinkLabel(link),
    ...(attention ? { link: voiceLinkNote(link, m.readiness.link), linkAttention: true } : {}),
    required: false,
    href: voiceLinkSettingsPath(link),
    actionLabel: m.readiness.goHandle,
  };
}

/** 体检全量项 → 抽屉行（顺序照服务端；体检没有语音模型项时在最前补一行语音链路）。 */
export function deriveReadinessRows(items: readonly HealthPrecheckItem[], m: Messages, options: ReadinessRowsOptions = {}): ReadinessRow[] {
  const link = options.link;
  const rows = items.map((item) => withLink(baseRow(item, items, m, options.voiceDialect), link, m));
  if (link === undefined || items.some((item) => item.key === VOICE_ROW_KEY)) return rows;
  const linkRow = voiceLinkOnlyRow(link, m);
  return linkRow !== undefined ? [linkRow, ...rows] : rows;
}

/** 顶部总状态。 */
export type ReadinessOverall =
  | { kind: 'checking' }
  | { kind: 'unavailable' }
  | { kind: 'blocked'; count: number; names: string[] }
  | { kind: 'pending'; count: number }
  | { kind: 'ready' };

/** rows 为 undefined = 体检还没拿到：有错误 → 体检接口不可用，否则 → 检查中。 */
export function deriveReadinessOverall(input: {
  rows: readonly ReadinessRow[] | undefined;
  summary: Pick<SetupSummary, 'rows' | 'loaded' | 'readyToStart'>;
  error: unknown;
}): ReadinessOverall {
  if (input.rows === undefined) return input.error !== null && input.error !== undefined ? { kind: 'unavailable' } : { kind: 'checking' };
  if (input.summary.loaded && !input.summary.readyToStart) {
    const names = blockingSetupRows(input.summary).map((row) => row.title);
    return { kind: 'blocked', count: names.length, names };
  }
  const count = input.rows.filter((row) => row.state === 'warn' || row.state === 'fail').length;
  return count > 0 ? { kind: 'pending', count } : { kind: 'ready' };
}

/** 总状态一句话（当前语言）。 */
export function readinessHeadline(overall: ReadinessOverall, t: Messages['readiness']['summary']): string {
  switch (overall.kind) {
    case 'checking':
      return t.checking;
    case 'unavailable':
      return t.unavailable;
    case 'blocked':
      return t.blocked(overall.count);
    case 'pending':
      return t.pending(overall.count);
    case 'ready':
      return t.ready;
  }
}

/** 侧栏状态点：tone 决定颜色（ok 正常色 / warn 告警色 / muted 次要色），text 是一句话（展开态一行、收起态悬停）。 */
export interface ReadinessIndicator {
  tone: 'ok' | 'warn' | 'muted';
  text: string;
  /** 点了去哪：缺省打开就绪中心；'account-key' = 只缺账户提供方那一项（例：代管模型还没填 Key），直达提供方给的落点。 */
  target?: 'account-key';
}

/**
 * 侧栏状态点判定（全局唯一的就绪入口，与抽屉同一份事实）：
 * 链路要人处理 → 告警 + 链路措辞；会话进行中（连接中 / 已连接）→ 只看链路；没有会话时体检已知且必需项没就绪 →
 * 告警 +「还不能开始：…未就绪」（与开始页同一句）；其余照链路（已配置 / 已连接 = 正常色，附单通道纪律）。
 * 账户提供方说这一轮的缺项该由它来说（keyBlock，例：代管的后台模型还没填 Key）→ 换成它给的那一句（与开始页同一句）；
 * 只缺这一项时 target='account-key'（点了直达提供方给的落点）。没有提供方时 keyBlock 恒为 undefined，照通用那句。
 * summary 缺省 = 体检还没拿到，只看链路（和原来一样）。
 */
export function readinessIndicator(
  link: VoiceLinkInfo,
  summary: Pick<SetupSummary, 'rows' | 'loaded' | 'readyToStart'> | undefined,
  m: Pick<Messages, 'setup' | 'shell'>,
  options: { keyBlock?: AccountKeyBlock } = {},
): ReadinessIndicator {
  const label = voiceLinkLabel(link);
  const calm = `${label} · ${m.shell.sidebar.singleVoiceSession}`;
  if (voiceLinkNeedsAttention(link.state)) return { tone: 'warn', text: label };
  if (link.state === 'connecting') return { tone: 'muted', text: label };
  if (link.state === 'connected') return { tone: 'ok', text: calm };
  if (summary !== undefined && summary.loaded && !summary.readyToStart) {
    const blocking = blockingSetupRows(summary);
    const keyBlock = options.keyBlock;
    if (keyBlock !== undefined) return { tone: 'warn', text: keyBlock.text, ...(keyBlock.others.length === 0 ? { target: 'account-key' as const } : {}) };
    return { tone: 'warn', text: m.setup.summary.blocked(blocking.map((row) => row.title)) };
  }
  return link.state === 'loading' ? { tone: 'muted', text: label } : { tone: 'ok', text: calm };
}
