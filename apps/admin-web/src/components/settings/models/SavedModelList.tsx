/**
 * 设置 › 模型与端点 › 一级列表的一张模型卡（前台语音模型 / 后台任务模型；12-01 按 WorkBuddy「设置 › 模型」重做）：
 *
 *   ┌ 前台语音模型                               高级设置（22）›  [+ 添加模型] ┐
 *   │ 负责听和说。自定义的语音模型端点保存在本机，点一条即可使用             │
 *   │ ▌[O] 本机 MiniCPM-o   MiniCPM-o  ✓使用中         [✎] [⚡] [🗑]          │ ← 使用中置顶：强调色底 + 左侧色条 + 徽标
 *   │  [G] 组织网关       OpenAI GPT-Live              使用 [✎] [⚡] [🗑]     │ ← 其余按最近使用 / 更新排序；点整行 =「使用」
 *   │      gw.example.com · gpt-live-1 · cedar  · 连通 · 120ms          │ ← 第二行：地址摘要 + 行内测试结果
 *   │  显示全部 15 条 ⌄                                                      │ ← 超过 ENTRY_COLLAPSE_AT 条折叠
 *   │ ───────────────────────────────────────────────────────────────────── │
 *   │ ⚡ 一键添加（预设） · 拉取原生配方                                     │ ← 前台的次要工具收进卡片底栏
 *   └───────────────────────────────────────────────────────────────────────┘
 *
 * - 行：服务商标记（ProviderMark）+ 名称 + 服务商短名 +「使用中」徽标（体检 / 链路有问题时徽标后跟一句状态，如「连不上」）；
 *   右侧三个图标按钮依次是编辑、测试连通性（行内显示时延或原因，按钮转圈）、删除（Popconfirm 二次确认）；
 *   非使用中的行悬停 / 聚焦时露出「使用」文字按钮，点整行也是「使用」（使用中的行不可点）；说明与 meta 悬停时发布到右侧解释面板；
 * - 三种列表态（savedModels.savedListState）：editable 正常；locked（配置文件提供）只读——只留测试连通性，卡片里一句锁提示；
 *   unsupported（旧核心没有该键）一句「当前版本不支持保存多个配置」+ 一条虚拟「当前配置」行（[编辑] 打开完整配置面）；
 * - 空列表：标题行不再重复「添加模型」，空态里一句引导 + 一个（普通权重的）「添加模型」——登录账户才是给普通用户的路径，这里不抢主按钮；
 * - activeEntryId 记的是代管来源时没有条目使用中，卡片顶部一句由账户提供方给的说明（空列表时不出：没有「下面」可点）；原始列表里认不出的条目在底部计数提示
 *   （原样保留，见 savedListWrite.ts）；
 * - 前台卡（ModelListPane 传进来）：底栏的「⚡ 一键添加（预设）」（presetAction，VoicePresetEntry）与「拉取原生配方」（headerExtra；底栏没工具就不出）、
 *   标题下方「应用推荐配方」提示（notice）；
 * - 标题行「高级设置（N）›」（「添加模型」之前）：整面二级弹窗（tier=all），扣掉条目自己管的键（savedModels.ROLE_ENTRY_MANAGED_FIELDS）与归能力页的工具开关；
 *   前台再按当前运行协议扣掉不生效的那组（savedModels.advancedExcludeOf），N 跟着变；unsupported 态不出（虚拟行的 [编辑] 已经打开整面）。
 * 卡片模型由纯函数 savedListModelOf 算出（entries 已按 orderEntries 排好），视图 SavedModelListView 纯 props（单测静态渲染）；
 * 取数与写入在 ModelListPane。
 */
import { useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { CheckCircleFilled, DeleteOutlined, DownOutlined, EditOutlined, InfoCircleOutlined, LockOutlined, PlusOutlined, UpOutlined, WarningOutlined, WifiOutlined } from '@ant-design/icons';
import { Button, Popconfirm, Tooltip } from 'antd';
import { useSettingsHelp } from '../../../store/settingsHelp';
import { useMessages, type Messages } from '../../../i18n/messages';
import { useAccountManagedActiveNote } from '../../../ext/account';
import type { ConfigCheckResult, ConfigNamespaceDescriptor, HealthPrecheckItem } from '../../../types/api';
import type { VoiceLinkInfo } from '../../../store/voiceLink';
import { fileProvidedHint } from '../../ConfigForm';
import { AdvancedSettingsLink } from '../compact';
import { helpEntryOf } from '../compact/SettingRow';
import { ProviderMark, providerShortName } from './ProviderMark';
import { deriveCardState, precheckItem, toneToStatus, type ModelCardState, type ModelCardTone, type StampedCheck } from './modelStatus';
import { dialectSelectable, voiceProviderById, voiceProviderOfDialect } from './voiceProviders';
import {
  ROLE_ENTRY_MANAGED_FIELDS,
  ROLE_NAMESPACE,
  ROLE_PRECHECK_KEY,
  activeEntryOf,
  advancedExcludeOf,
  managedActiveIdOf,
  orderEntries,
  savedListRaw,
  unreadableCount,
  brainRuntimeOf,
  endpointHost,
  entryHasSecret,
  entryModelOf,
  entryVoiceOf,
  formatStamp,
  isVoiceEntry,
  providerOfEntry,
  recipeSummary,
  runtimeConfigured,
  showsStandaloneRow,
  standaloneChoiceOf,
  tlsChoiceOf,
  savedEntriesOf,
  savedListField,
  savedListState,
  voiceProviderOfEntry,
  voiceRuntimeOf,
  entryWireDialect,
  type ModelRole,
  type SavedEntry,
  type SavedListState,
} from './savedModels';
import './models.css';

export interface SavedListModel {
  role: ModelRole;
  state: SavedListState;
  /** 显示顺序（orderEntries：使用中置顶，其余按最近使用 / 更新降序）。 */
  entries: SavedEntry[];
  /** 使用中条目的 id（没有 → undefined）。 */
  activeId?: string;
  /** activeEntryId 记的是账户提供方代管的来源：自定义列表里没有条目使用中。 */
  managedActiveId?: string;
  /** 原始列表里认不出的条目数（原样保留，不显示）。 */
  unreadable?: number;
  /** 使用中条目（或虚拟行）的状态灯。 */
  activeState: ModelCardState;
  /** 运行键摘要（虚拟行用；未配置为空串）。 */
  runtimeSummary: string;
  runtimeConfigured: boolean;
  /** locked 时：由哪个文件提供。 */
  fileHint?: string;
  /** 「高级设置（N）」要扣掉的键（缺省 ROLE_ENTRY_MANAGED_FIELDS[role]；前台按运行协议再扣一组，见 advancedExcludeOf）。 */
  advancedExclude?: readonly string[];
  /** 前台运行协议（o5-adapter.dialect；gpt-live 时标题行不出「拉取原生配方」）；后台没有。 */
  dialect?: string;
}

export interface SavedListModelInput {
  role: ModelRole;
  descriptor: ConfigNamespaceDescriptor | undefined;
  precheck?: readonly HealthPrecheckItem[];
  /** 会话链路（只有前台传）。 */
  link?: Pick<VoiceLinkInfo, 'state' | 'reason'>;
  /** 最近一次手动测试连接（10s 内覆盖状态灯）。 */
  check?: StampedCheck;
  now?: number;
}

/** 分区模型（纯函数）。 */
export function savedListModelOf(input: SavedListModelInput, m: Messages): SavedListModel {
  const { role, descriptor } = input;
  const state = savedListState(descriptor, role);
  const stored = savedEntriesOf(descriptor, role);
  const active = activeEntryOf(role, stored, descriptor);
  const entries = orderEntries(stored, active?.id);
  const managedActiveId = managedActiveIdOf(descriptor);
  const unreadable = unreadableCount(role, savedListRaw(descriptor, role));
  const activeState = deriveCardState(
    {
      precheck: precheckItem(input.precheck, ROLE_PRECHECK_KEY[role]),
      ...(role === 'voice' && input.link !== undefined ? { link: input.link } : {}),
      ...(input.check !== undefined ? { check: input.check } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    },
    m.settings.modelsPanel.status,
  );
  const configured = runtimeConfigured(role, descriptor);
  let runtimeSummary = '';
  if (configured) {
    if (role === 'voice') {
      const runtime = voiceRuntimeOf(descriptor);
      // 虚拟行的服务商按运行协议：gpt-live → GPT-Live，其余都是 MiniCPM-o 5.5 协议（omni）
      runtimeSummary = `${m.settings.modelsPanel.voice.providers[voiceProviderOfDialect(runtime.dialect)]} · ${runtime.backendWsUrl}${runtime.dialect !== '' ? ` · ${runtime.dialect}` : ''}`;
    } else {
      const runtime = brainRuntimeOf(descriptor);
      runtimeSummary = `${runtime.model} · ${endpointHost(runtime.endpoint)}`;
    }
  }
  const field = savedListField(descriptor, role);
  return {
    role,
    state,
    entries,
    ...(active !== undefined ? { activeId: active.id } : {}),
    ...(managedActiveId !== undefined ? { managedActiveId } : {}),
    ...(unreadable > 0 ? { unreadable } : {}),
    activeState,
    runtimeSummary,
    runtimeConfigured: configured,
    ...(state === 'locked' && field !== undefined ? { fileHint: fileProvidedHint(field) } : {}),
    advancedExclude: advancedExcludeOf(role, descriptor),
    ...(role === 'voice' ? { dialect: voiceRuntimeOf(descriptor).dialect } : {}),
  };
}

/**
 * 条目一行里的摘要：前台 MiniCPM-o 5.5「服务商 · wss://…」（如 `MiniCPM-o（Omni / MiniCPM-o 5.5） · wss://…`，端口会漂，给全地址）；
 * 有模型 / 音色预设的第三方服务商「服务商 · host」（官方地址路径长，只给 host）；后台「deepseek-chat · api.deepseek.com」。
 */
export function entrySummary(entry: SavedEntry, m: Messages): string {
  if (isVoiceEntry(entry)) {
    const providerId = voiceProviderOfEntry(entry);
    const preset = voiceProviderById(providerId);
    const where = preset.models.length > 0 || preset.voices.length > 0 ? endpointHost(entry.backendWsUrl) : entry.backendWsUrl;
    return `${m.settings.modelsPanel.voice.providers[providerId]} · ${where}`;
  }
  return `${entry.model} · ${endpointHost(entry.endpoint)}`;
}

/**
 * 右侧解释面板的小条目（服务商 / 端点 / 模型 / 音色 / 协议 / 配方 / TLS / standalone / 凭据 / 备注 / 创建 / 更新 [+ 状态]）：
 * 模型 / 音色只对 GPT-Live 列出；协议只对能选协议的服务商（MiniCPM-o 5.5）列出；配方只对支持配方的服务商列出；
 * TLS 只在条目存了时列出（两种服务商都有）；standalone 只在 v4 条目存了时列出。
 */
export function entryHelpMeta(entry: SavedEntry, m: Messages, state?: ModelCardState): Array<{ label: string; value: string }> {
  const t = m.settings.modelsPanel;
  const meta: Array<{ label: string; value: string }> = [];
  if (isVoiceEntry(entry)) {
    const providerId = voiceProviderOfEntry(entry);
    const preset = voiceProviderById(providerId);
    meta.push({ label: t.list.meta.provider, value: t.voice.providers[providerId] }, { label: t.list.meta.endpoint, value: entry.backendWsUrl });
    if (preset.models.length > 0) meta.push({ label: t.list.meta.model, value: entryModelOf(entry) });
    if (preset.voices.length > 0) meta.push({ label: t.list.meta.voice, value: entryVoiceOf(entry) });
    if (entry.dialect !== undefined && dialectSelectable(preset)) meta.push({ label: t.list.meta.dialect, value: entry.dialect });
    if (preset.supportsRecipe) {
      meta.push({ label: t.list.meta.recipe, value: recipeSummary(entry, t.editor) });
    }
    const tls = tlsChoiceOf(entry);
    if (tls !== 'inherit') meta.push({ label: t.list.meta.tls, value: t.editor.tlsOptions[tls] });
    const standalone = standaloneChoiceOf(entry);
    if (showsStandaloneRow(entry) && standalone !== 'inherit') meta.push({ label: t.list.meta.standalone, value: t.editor.standaloneOptions[standalone] });
  } else {
    meta.push(
      { label: t.list.meta.provider, value: t.brain.providers[providerOfEntry(entry)] },
      { label: t.list.meta.endpoint, value: entry.endpoint },
      { label: t.list.meta.model, value: entry.model },
    );
  }
  meta.push({ label: t.list.meta.secret, value: entryHasSecret(entry) ? t.list.secretSaved : t.list.secretNone });
  if (entry.note !== undefined && entry.note !== '') meta.push({ label: t.list.meta.note, value: entry.note });
  const created = formatStamp(entry.createdAt);
  const updated = formatStamp(entry.updatedAt);
  if (created !== '') meta.push({ label: t.list.meta.created, value: created });
  if (updated !== '' && updated !== created) meta.push({ label: t.list.meta.updated, value: updated });
  if (state !== undefined) meta.push({ label: t.list.meta.status, value: state.detail !== undefined && state.detail !== '' ? `${state.text} · ${state.detail}` : state.text });
  return meta;
}

/**
 * 行第二行的地址摘要（服务商已在第一行的短名里，这里不重复）：MiniCPM-o 5.5「wss://… · semantic-v4」（端口会漂，给全地址；存了协议才带）；
 * 有模型 / 音色预设的服务商（GPT-Live / Gemini Live / Qwen-Omni Realtime）「host · 模型 · 音色」；MOSS「host」；
 * 后台「deepseek-chat · api.deepseek.com」。
 */
export function entryWhere(entry: SavedEntry): string {
  if (isVoiceEntry(entry)) {
    const providerId = voiceProviderOfEntry(entry);
    const preset = voiceProviderById(providerId);
    if (preset.models.length > 0 || preset.voices.length > 0) return [endpointHost(entry.backendWsUrl), entryModelOf(entry), entryVoiceOf(entry)].join(' · ');
    if (providerId === 'moss-live') return endpointHost(entry.backendWsUrl);
    return `${entry.backendWsUrl} · ${entryWireDialect(entry)}`;
  }
  return `${entry.model} · ${endpointHost(entry.endpoint)}`;
}

/** 条目的服务商 id（行首标记与短名用）：前台按 voiceProviders，后台按 brainProviders。 */
export function entryProviderId(entry: SavedEntry): string {
  return isVoiceEntry(entry) ? voiceProviderOfEntry(entry) : providerOfEntry(entry);
}

/** 服务商显示名（当前语言）。 */
export function entryProviderName(entry: SavedEntry, m: Messages): string {
  const t = m.settings.modelsPanel;
  return isVoiceEntry(entry) ? t.voice.providers[voiceProviderOfEntry(entry)] : t.brain.providers[providerOfEntry(entry)];
}

/** 行内「测试连通性」的状态（ModelListPane 持有，按条目 id 记）。 */
export type EntryCheckState = { status: 'pending' } | { status: 'done'; result: ConfigCheckResult } | { status: 'error'; message: string };

/** 卡片里默认列出的条数（使用中 + 最近用过的）；多出来的折叠在「显示全部 N 条」后面。 */
export const ENTRY_COLLAPSE_AT = 5;

export interface SavedModelListViewProps {
  model: SavedListModel;
  title: string;
  /** 标题下的一句说明。 */
  description?: string;
  /** 底栏的工具（前台：拉取原生配方）。 */
  headerExtra?: ReactNode;
  /** 底栏最前面的入口（前台：按预设一键添加）；列表只读 / 旧核心时不出。 */
  presetAction?: ReactNode;
  /** 空列表引导里「添加模型」后面追加的入口（目前没人传：一键预设 12-01 起只放底栏）。 */
  emptyExtra?: ReactNode;
  /** 标题下方、条目之前的一条提示（前台：协议变了又没存全配方时的「应用推荐配方」）。 */
  notice?: ReactNode;
  /** 正在「使用」中的条目 id（「使用」按钮转圈）。 */
  busyId?: string;
  /** 正在删除的条目 id。 */
  deletingId?: string;
  /** 行内测试连通性的状态（按条目 id）。 */
  checks?: Readonly<Record<string, EntryCheckState>>;
  /** 默认列出几条（缺省 ENTRY_COLLAPSE_AT）。 */
  collapseAt?: number;
  onAdd: (role: ModelRole) => void;
  onEdit: (role: ModelRole, id: string) => void;
  onUse: (role: ModelRole, entry: SavedEntry) => void;
  /** 测试连通性（不给 = 不出按钮）。 */
  onCheck?: (role: ModelRole, entry: SavedEntry) => void;
  /** 删除（不给 = 不出按钮）。 */
  onDelete?: (role: ModelRole, entry: SavedEntry) => void;
  /** 虚拟行的「编辑」：打开该配置面的完整二级弹窗。 */
  onEditRuntime: (role: ModelRole) => void;
}

const stop = (event: MouseEvent): void => event.stopPropagation();

/** 悬停 / 聚焦时把条目说明发布到右侧解释面板（与 SettingRow 同一个 store、同一套 helpEntryOf）。 */
function useHelpHover(entry: ReturnType<typeof helpEntryOf>) {
  const publish = useSettingsHelp((state) => state.publish);
  const clear = useSettingsHelp((state) => state.clear);
  const show = (): void => {
    if (entry !== null) publish(entry);
  };
  const hide = (): void => {
    if (entry !== null) clear();
  };
  return { onMouseEnter: show, onMouseLeave: hide, onFocusCapture: show, onBlurCapture: hide };
}

/** 「使用中」徽标后面要不要跟一句状态：只有出问题（缺配置 / 待处理 / 连不上 / 未开启）时才说，平时只亮徽标。 */
function stateWorthShowing(tone: ModelCardTone): boolean {
  return tone === 'fail' || tone === 'warn' || tone === 'off';
}

/** 行内测试结果（第二行末尾）。 */
function CheckResult({ check }: { check: EntryCheckState | undefined }) {
  const t = useMessages().settings.modelsPanel.list;
  if (check === undefined) return null;
  if (check.status === 'pending') {
    return (
      <span className="cpm-model-entry-check" data-check="pending">
        {t.checking}
      </span>
    );
  }
  const ok = check.status === 'done' && check.result.ok;
  const reason = check.status === 'done' ? check.result.detail : check.message;
  const text = ok && check.status === 'done' ? t.checkOk(check.result.latencyMs) : t.checkFailed(reason);
  return (
    <span className="cpm-model-entry-check" data-check={ok ? 'ok' : 'fail'} title={reason !== '' ? reason : text}>
      {ok ? <CheckCircleFilled aria-hidden /> : <WarningOutlined aria-hidden />} {text}
    </span>
  );
}

interface EntryRowProps {
  model: SavedListModel;
  entry: SavedEntry;
  busyId?: string;
  deletingId?: string;
  check?: EntryCheckState;
  onEdit: SavedModelListViewProps['onEdit'];
  onUse: SavedModelListViewProps['onUse'];
  onCheck?: SavedModelListViewProps['onCheck'];
  onDelete?: SavedModelListViewProps['onDelete'];
}

function EntryRow({ model, entry, busyId, deletingId, check, onEdit, onUse, onCheck, onDelete }: EntryRowProps) {
  const m = useMessages();
  const t = m.settings.modelsPanel.list;
  const active = entry.id === model.activeId;
  const editable = model.state === 'editable';
  const usable = editable && !active;
  const where = entryWhere(entry);
  const providerName = entryProviderName(entry, m);
  const tone = active ? model.activeState.tone : undefined;
  const hover = useHelpHover(helpEntryOf({ label: entry.label, help: active ? t.helpActive : t.helpInactive, helpMeta: entryHelpMeta(entry, m, active ? model.activeState : undefined) }));
  const use = (): void => {
    if (usable && busyId !== entry.id) onUse(model.role, entry);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      use();
    }
  };
  const classes = ['cpm-model-entry', active ? 'cpm-model-entry-active' : '', usable ? 'cpm-model-entry-usable' : ''].filter((part) => part !== '').join(' ');
  return (
    <div
      className={classes}
      data-key={entry.id}
      data-status={tone !== undefined ? toneToStatus(tone) : 'neutral'}
      role={usable ? 'button' : 'listitem'}
      tabIndex={usable ? 0 : undefined}
      aria-current={active ? 'true' : undefined}
      aria-busy={busyId === entry.id ? true : undefined}
      onClick={usable ? use : undefined}
      onKeyDown={usable ? onKeyDown : undefined}
      {...hover}
    >
      <ProviderMark role={model.role} provider={entryProviderId(entry)} />
      <div className="cpm-model-entry-body">
        <div className="cpm-model-entry-title">
          <span className="cpm-model-entry-name" title={entry.label}>
            {entry.label}
          </span>
          <span className="cpm-model-entry-provider" title={providerName}>
            {providerShortName(providerName)}
          </span>
          {active && (
            <span className="cpm-model-entry-inuse" data-tone={tone}>
              <CheckCircleFilled aria-hidden /> {t.inUse}
            </span>
          )}
          {active && tone !== undefined && stateWorthShowing(tone) && (
            <span className="cpm-model-entry-state" data-tone={tone} title={model.activeState.detail ?? model.activeState.text}>
              {model.activeState.text}
            </span>
          )}
        </div>
        <div className="cpm-model-entry-sub">
          <span className="cpm-model-entry-summary" title={where}>
            {where}
          </span>
          <CheckResult check={check} />
        </div>
      </div>
      <span className="cpm-model-entry-actions" onClick={stop}>
        {usable && (
          <Button type="text" size="small" className="cpm-model-use" loading={busyId === entry.id} onClick={use}>
            {t.use}
          </Button>
        )}
        {editable && (
          <Tooltip title={t.edit}>
            <Button type="text" size="small" className="cpm-model-edit" aria-label={t.edit} icon={<EditOutlined />} onClick={() => onEdit(model.role, entry.id)} />
          </Tooltip>
        )}
        {onCheck !== undefined && (
          <Tooltip title={t.check}>
            <Button type="text" size="small" className="cpm-model-check" aria-label={t.check} icon={<WifiOutlined />} loading={check?.status === 'pending'} onClick={() => onCheck(model.role, entry)} />
          </Tooltip>
        )}
        {editable && onDelete !== undefined && (
          <Popconfirm
            title={t.deleteTitle(entry.label)}
            description={active ? t.deleteActiveDetail : t.deleteDetail}
            okText={t.delete}
            okButtonProps={{ danger: true }}
            cancelText={m.common.cancel}
            onConfirm={() => onDelete(model.role, entry)}
          >
            <Tooltip title={t.delete}>
              <Button type="text" size="small" className="cpm-model-delete" aria-label={t.delete} icon={<DeleteOutlined />} loading={deletingId === entry.id} />
            </Tooltip>
          </Popconfirm>
        )}
      </span>
    </div>
  );
}

/** 旧核心没有列表键时的虚拟「当前配置」行：只读，[编辑] 直接开完整配置面。 */
function RuntimeRow({ model, onEditRuntime }: { model: SavedListModel; onEditRuntime: SavedModelListViewProps['onEditRuntime'] }) {
  const m = useMessages();
  const t = m.settings.modelsPanel.list;
  const summary = model.runtimeConfigured ? model.runtimeSummary : t.notConfigured;
  const tone = model.activeState.tone;
  const hover = useHelpHover(helpEntryOf({ label: t.currentConfig, help: t.helpVirtual, helpMeta: [{ label: t.meta.status, value: model.activeState.text }] }));
  return (
    <div className="cpm-model-entry cpm-model-entry-runtime" data-key="runtime" data-status={toneToStatus(tone)} role="listitem" {...hover}>
      <ProviderMark role={model.role} provider="runtime" />
      <div className="cpm-model-entry-body">
        <div className="cpm-model-entry-title">
          <span className="cpm-model-entry-name">{t.currentConfig}</span>
          <span className="cpm-model-entry-state" data-tone={tone}>
            {model.activeState.text}
          </span>
        </div>
        <div className="cpm-model-entry-sub">
          <span className="cpm-model-entry-summary" title={summary}>
            {summary}
          </span>
        </div>
      </div>
      <span className="cpm-model-entry-actions">
        <Tooltip title={t.edit}>
          <Button type="text" size="small" className="cpm-model-edit" aria-label={t.edit} icon={<EditOutlined />} onClick={() => onEditRuntime(model.role)} />
        </Tooltip>
      </span>
    </div>
  );
}

export function SavedModelListView({
  model,
  title,
  description,
  headerExtra,
  presetAction,
  emptyExtra,
  notice,
  busyId,
  deletingId,
  checks,
  collapseAt = ENTRY_COLLAPSE_AT,
  onAdd,
  onEdit,
  onUse,
  onCheck,
  onDelete,
  onEditRuntime,
}: SavedModelListViewProps) {
  const t = useMessages().settings.modelsPanel.list;
  // 代管说明那一行的文案由账户提供方给（没装提供方时 undefined，这一行不出）
  const managedActiveNote = useAccountManagedActiveNote();
  const [expanded, setExpanded] = useState(false);
  const editable = model.state === 'editable';
  const empty = model.state !== 'unsupported' && model.entries.length === 0;
  const overflow = model.entries.length > collapseAt + 1;
  const shown = overflow && !expanded ? model.entries.slice(0, collapseAt) : model.entries;
  const advanced = model.state !== 'unsupported' ? <AdvancedSettingsLink namespace={ROLE_NAMESPACE[model.role]} tier="all" exclude={model.advancedExclude ?? ROLE_ENTRY_MANAGED_FIELDS[model.role]} /> : null;
  const preset = editable ? presetAction : null;
  const hasFootTools = (preset !== null && preset !== undefined) || (headerExtra !== null && headerExtra !== undefined);
  return (
    <section className="cpm-model-section cpm-model-card cpm-card" data-role={model.role} data-state={model.state} aria-label={title}>
      <header className="cpm-model-section-head">
        <h3 className="cpm-model-section-title" title={title}>
          {title}
        </h3>
        <span className="cpm-model-section-actions">
          {advanced}
          {editable && !empty && (
            <Button size="small" icon={<PlusOutlined />} className="cpm-model-add" onClick={() => onAdd(model.role)}>
              {t.add}
            </Button>
          )}
        </span>
      </header>
      {description !== undefined && description !== '' && <p className="cpm-model-card-desc">{description}</p>}
      {notice}
      {model.managedActiveId !== undefined && !empty && managedActiveNote !== undefined && (
        <div className="cpm-model-note cpm-model-note-info" data-note="managed">
          <InfoCircleOutlined aria-hidden /> {managedActiveNote}
        </div>
      )}
      {model.state === 'unsupported' && (
        <div className="cpm-model-note" data-note="unsupported">
          {t.unsupported}
        </div>
      )}
      {model.state === 'locked' && (
        <div className="cpm-model-note" data-note="locked" title={model.fileHint}>
          <LockOutlined aria-hidden /> {t.fileLocked}
          {model.fileHint !== undefined && ` · ${model.fileHint}`}
        </div>
      )}
      {model.state === 'unsupported' ? (
        <div className="cpm-model-entries" role="list">
          <RuntimeRow model={model} onEditRuntime={onEditRuntime} />
        </div>
      ) : empty ? (
        <div className="cpm-model-empty" data-note="empty">
          <div className="cpm-model-empty-title">{t.empty}</div>
          <div className="cpm-model-empty-hint">{t.emptyHint[model.role]}</div>
          {editable && (
            <div className="cpm-model-empty-actions">
              <Button size="small" icon={<PlusOutlined />} className="cpm-model-add" onClick={() => onAdd(model.role)}>
                {t.add}
              </Button>
              {emptyExtra !== undefined && emptyExtra !== null && <span className="cpm-model-empty-extra">{emptyExtra}</span>}
            </div>
          )}
        </div>
      ) : (
        <div className="cpm-model-entries" role="list">
          {shown.map((entry) => (
            <EntryRow
              key={entry.id}
              model={model}
              entry={entry}
              {...(busyId !== undefined ? { busyId } : {})}
              {...(deletingId !== undefined ? { deletingId } : {})}
              {...(checks?.[entry.id] !== undefined ? { check: checks[entry.id] } : {})}
              onEdit={onEdit}
              onUse={onUse}
              {...(onCheck !== undefined ? { onCheck } : {})}
              {...(onDelete !== undefined ? { onDelete } : {})}
            />
          ))}
          {overflow && (
            <button type="button" className="cpm-model-more" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
              {expanded ? (
                <>
                  {t.showLess} <UpOutlined aria-hidden />
                </>
              ) : (
                <>
                  {t.showAll(model.entries.length)} <DownOutlined aria-hidden />
                </>
              )}
            </button>
          )}
        </div>
      )}
      {model.unreadable !== undefined && model.unreadable > 0 && (
        <div className="cpm-model-note" data-note="unreadable">
          {t.unreadable(model.unreadable)}
        </div>
      )}
      {hasFootTools && (
        <footer className="cpm-model-card-foot">
          {preset}
          {headerExtra}
        </footer>
      )}
    </section>
  );
}
