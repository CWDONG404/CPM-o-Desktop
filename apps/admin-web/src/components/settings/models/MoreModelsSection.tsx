/**
 * 设置 › 模型与端点 › 「更多模型能力」（列表页第三个分区）：语音转文字（ASR）/ 记忆语义检索（Embedding）/ 任务分派判定（委派路由）/ 编程智能体（子智能体 CLI），
 * 行名按用途命名、术语留在括号里（文案在 settings.modelsPanel.more.*.title）；
 * 每行一个 SettingRow（compact）：状态点 + 名称 + 状态短词（meta）…… 右侧 [行内一键动作] [配置 ›]（AdvancedSettingsLink tier=all：
 * 这些配置面在新结构里没有自己的主面，二级弹窗显示全部档位）；子智能体行是去「能力」页的页面深链。
 * 说明（为什么重要 / 现状）不再写在行里，悬停 / 聚焦时由 SettingRow 发布到右侧解释面板。
 * - ASR：状态词复用 AsrLocalModelCard 的 asrCardState 口径（m.asr.card.state），行内一键动作复用 AsrQuickEnable；
 * - Embedding：why 按 search.embeddingProvider 分口径（与体检 checkEmbedding 一致：只有 remote 算外部端点，其余按默认 local）——
 *   local 是「本机计算、不用 Key」，未就绪时带「模型未下载时只走关键词全文匹配」后缀；remote 才是「一把 Key」，缺 Key 时带「FTS-only 降级」后缀，
 *   Key 本身在「配置 ›」的二级弹窗里填；
 * - 任务分派判定：brain-router 的 model / baseUrl 都留空 = 跟随任务模型（默认）；
 * - 编程智能体：体检 executor 项的 agents 汇成一句「Claude Code · Codex 可用 · Gemini 未启用」（agentsSummary 纯函数）。
 * 行模型由纯函数 moreModelRows 算出（单测），视图 MoreModelRowsView / MoreModelRowView 纯 props。
 */
import type { ReactNode } from 'react';
import { RightOutlined } from '@ant-design/icons';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { fetchHealthPrecheck } from '../../../api/admin';
import { useAsrStatus } from '../../../hooks/useAsrLocal';
import { useConfig } from '../../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useMessages, type Messages } from '../../../i18n/messages';
import type { AgentCliStatus, AsrStatus, HealthPrecheckItem } from '../../../types/api';
import { AsrQuickEnable } from '../../setup/AsrQuickEnable';
import { asrCardState } from '../AsrLocalModelCard';
import { CAPABILITY_SECTIONS, capabilityHref } from '../capabilityHomes';
import { AdvancedSettingsLink, SettingRow } from '../compact';
import { stringValue } from './brainProviders';
import { precheckItem, precheckTone, toneToStatus, type ModelCardTone } from './modelStatus';
import './models.css';

export type MoreRowKey = 'asr' | 'embedding' | 'router' | 'agents';

export interface MoreModelRow {
  key: MoreRowKey;
  tone: ModelCardTone;
  title: string;
  /** 状态短词（已就绪 / 缺配置 / 跟随任务模型 …）。 */
  status: string;
  /** 一句话：为什么重要 / 现状（进右侧解释面板）。 */
  why: string;
  /** 行尾动作文案（「配置」/「管理」）。 */
  actionLabel: string;
  /** 配置 namespace：动作 = 打开二级弹窗（全部档位）。 */
  namespace?: string;
  /** 页面深链（子智能体 → 能力页）；与 namespace 二选一。 */
  href?: string;
}

export interface MoreRowsInput {
  precheck: readonly HealthPrecheckItem[] | undefined;
  asr: AsrStatus | undefined;
  /** brain-router 的 model / baseUrl 当前值（配置没到为 undefined）。 */
  router: { model: string; baseUrl: string } | undefined;
  /** search.embeddingProvider 当前值：只有 'remote' 用外部端点口径，其余（含配置没到）按默认 local。 */
  embeddingProvider: string | undefined;
}

function toneWord(tone: ModelCardTone, t: Messages['settings']['modelsPanel']['status']): string {
  return tone === 'off' ? t.off : tone === 'fail' ? t.missing : tone === 'warn' ? t.pending : tone === 'checking' ? t.checking : t.ready;
}

/** 四行的数据（纯函数）。 */
export function moreModelRows(input: MoreRowsInput, m: Messages): MoreModelRow[] {
  const t = m.settings.modelsPanel.more;
  const status = m.settings.modelsPanel.status;
  const toneOf = (key: string): ModelCardTone => {
    const item = precheckItem(input.precheck, key);
    return item === undefined ? 'checking' : precheckTone(item);
  };
  const asrTone = toneOf('asr');
  const embeddingTone = toneOf('embedding');
  const agentsTone = toneOf('executor');
  const routerCustom = input.router !== undefined && (input.router.model.trim() !== '' || input.router.baseUrl.trim() !== '');
  const embedding = input.embeddingProvider === 'remote' ? t.embedding.remote : t.embedding.local;
  return [
    {
      key: 'asr',
      tone: asrTone,
      title: t.asr.title,
      status: input.asr !== undefined ? m.asr.card.state[asrCardState(input.asr)] : toneWord(asrTone, status),
      why: t.asr.why,
      namespace: 'asr',
      actionLabel: t.configure,
    },
    {
      key: 'embedding',
      tone: embeddingTone,
      title: t.embedding.title,
      status: toneWord(embeddingTone, status),
      why: embeddingTone === 'fail' || embeddingTone === 'warn' ? `${embedding.why} · ${embedding.degraded}` : embedding.why,
      namespace: 'search',
      actionLabel: t.configure,
    },
    {
      key: 'router',
      tone: input.router === undefined ? 'checking' : routerCustom ? 'ok' : 'off',
      title: t.router.title,
      status: input.router === undefined ? status.checking : routerCustom ? t.router.custom(input.router.model.trim() !== '' ? input.router.model : input.router.baseUrl) : t.router.follow,
      why: t.router.why,
      namespace: 'brain-router',
      actionLabel: t.configure,
    },
    {
      key: 'agents',
      tone: agentsTone,
      title: t.agents.title,
      status: toneWord(agentsTone, status),
      why: t.agents.why,
      href: capabilityHref(CAPABILITY_SECTIONS.agents),
      actionLabel: t.manage,
    },
  ];
}

/**
 * 子智能体行的状态词：`Claude Code · Codex 可用 · Gemini 未启用`；只有「未安装」时才列出未安装的名字；没有数据 → undefined（用体检状态词）。
 */
export function agentsSummary(agents: readonly AgentCliStatus[] | undefined, t: Messages['settings']['modelsPanel']['more']['agents']): string | undefined {
  if (agents === undefined || agents.length === 0) return undefined;
  const names = (list: readonly AgentCliStatus[]): string => list.map((agent) => agent.label).join(' · ');
  const available = agents.filter((agent) => agent.found && agent.enabled);
  const disabled = agents.filter((agent) => agent.found && !agent.enabled);
  const missing = agents.filter((agent) => !agent.found);
  const parts = [available.length > 0 ? t.available(names(available)) : '', disabled.length > 0 ? t.disabled(names(disabled)) : ''].filter((part) => part !== '');
  if (parts.length === 0) return missing.length > 0 ? t.missing(names(missing)) : undefined;
  return parts.join(' · ');
}

export interface MoreModelRowViewProps {
  row: MoreModelRow;
  /** 控件区里「配置 ›」之前的行内动作（ASR 一键开启 / 下载进度）。 */
  extra?: ReactNode;
  /** 覆盖状态短词（子智能体行的汇总句）。 */
  meta?: string;
}

export function MoreModelRowView({ row, extra, meta }: MoreModelRowViewProps) {
  const m = useMessages();
  const text = meta ?? row.status;
  return (
    <SettingRow
      className="cpm-more-model-row"
      data-key={row.key}
      status={toneToStatus(row.tone)}
      label={row.title}
      meta={
        <span className="cpm-model-entry-summary" data-tone={row.tone} title={text}>
          {text}
        </span>
      }
      help={row.why}
      helpTitle={row.title}
      helpMeta={[{ label: m.settings.modelsPanel.list.meta.status, value: text }]}
      control={
        <span className="cpm-model-entry-actions">
          {extra}
          {row.namespace !== undefined ? (
            <AdvancedSettingsLink namespace={row.namespace} tier="all" label={row.actionLabel} />
          ) : row.href !== undefined ? (
            <Link to={row.href} style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
              {row.actionLabel} <RightOutlined style={{ fontSize: 9 }} />
            </Link>
          ) : null}
        </span>
      }
    />
  );
}

export interface MoreModelRowsViewProps {
  rows: readonly MoreModelRow[];
  extras?: Partial<Record<MoreRowKey, ReactNode>>;
  metas?: Partial<Record<MoreRowKey, string>>;
}

/** 分区标题 + 四行（纯 props）。 */
export function MoreModelRowsView({ rows, extras, metas }: MoreModelRowsViewProps) {
  const t = useMessages().settings.modelsPanel.more;
  return (
    <section className="cpm-model-section cpm-model-card cpm-card cpm-more-models" data-role="more">
      <header className="cpm-model-section-head">
        <h3 className="cpm-model-section-title">{t.title(rows.length)}</h3>
      </header>
      {rows.map((row) => (
        <MoreModelRowView key={row.key} row={row} extra={extras?.[row.key]} {...(metas?.[row.key] !== undefined ? { meta: metas[row.key] } : {})} />
      ))}
    </section>
  );
}

export function MoreModelsSection() {
  const m = useMessages();
  const precheck = useQuery({ queryKey: PRECHECK_QUERY_KEY, queryFn: fetchHealthPrecheck, retry: false, staleTime: 30_000 });
  const asr = useAsrStatus();
  const router = useConfig('brain-router');
  const search = useConfig('search');
  const rows = moreModelRows(
    {
      precheck: precheck.data?.items,
      asr: asr.data,
      router: router.data === undefined ? undefined : { model: stringValue(router.data.fields, 'model'), baseUrl: stringValue(router.data.fields, 'baseUrl') },
      embeddingProvider: search.data === undefined ? undefined : stringValue(search.data.fields, 'embeddingProvider'),
    },
    m,
  );
  const executor = precheckItem(precheck.data?.items, 'executor');
  const asrItem = precheckItem(precheck.data?.items, 'asr');
  const asrRowState = asrItem === undefined ? 'unknown' : asrItem.off === true ? 'off' : asrItem.status;
  const agents = agentsSummary(executor?.agents, m.settings.modelsPanel.more.agents);
  return (
    <MoreModelRowsView
      rows={rows}
      extras={{ asr: asrRowState !== 'ok' ? <AsrQuickEnable rowState={asrRowState} /> : undefined }}
      metas={agents !== undefined ? { agents } : {}}
    />
  );
}
