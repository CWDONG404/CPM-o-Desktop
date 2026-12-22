/**
 * 设置 › 模型与端点 › 就地二级编辑器（新增 / 编辑一条已保存配置；ModelsPane 在 view=edit 时把中栏整体切成它，不叠弹窗）：
 *
 *   ‹ 模型与端点  ›  新增后台任务模型 / 编辑 · DeepSeek
 *   名称        [__________]            ← 字段全部是 SettingRow：名称在前、控件在后、一行；说明悬停时进右侧解释面板
 *   服务商      [DeepSeek ▾]
 *   …
 *   [测试连接] [保存] [保存并使用]                                        [删除]
 *
 * - 后台：名称 / 服务商（预设，选中后按 applyProviderPreset 预填端点 + 默认模型名，手改过的不覆盖）/ 端点 / 模型名（可输入的预设列表）/
 *   API Key（Password；已保存时占位 `已保存（sk-***abc）`，行尾「清除」）/ 备注；协议只读徽标（claude* → Anthropic Messages）；
 * - 前台：名称 / 服务商（与后台同构的下拉，voiceProviders 预设：MiniCPM-o / OpenAI GPT-Live / MOSS Live / Gemini Live / Qwen-Omni Realtime；
 *   选中后按 applyVoiceProviderPreset 预填 WS 地址 / 模型名 / 音色、清理不支持的协议 / 配方，手改过的不覆盖）/ WS 地址（说明与占位按服务商）/ Token（说明按服务商）/
 *   跳过 TLS 证书校验（三态：沿用当前 / 跳过 / 不跳过，两种服务商都有——端点属性，配方不写它，只能由条目带；新条目默认「不跳过」）/
 *   MiniCPM-o：semantic-v5 参考音频语言 / 独立文本通道（三态）/ 配方摘要行（Profile 默认跟随部署，钉了时行尾「改为跟随部署」；
 *   条目使用中时「记下当前配方」把运行键里的配方快照进草稿，存了配方时「清除配方」回到「使用时沿用当前值」）；
 *   GPT-Live：模型名（AutoComplete，预设 gpt-live-1）/ 音色（AutoComplete，marin 等常见值，允许自填），服务商行尾一句「按分钟计费 · 不支持视频」；
 *   Gemini Live / Qwen-Omni Realtime：模型名 / 音色（同一组 AutoComplete，含各自默认值），「使用」分别写 o5-adapter.providerModel / providerVoice；
 *   最后备注；新增前台条目时标题行右侧「从预设填入」（voicePresets.ts，选中即填全部字段、仍可改），列表里已有同地址的条目时字段下方一条
 *  「已存在，直接使用」；
 * - 页脚：测试连接（草稿映射成运行键形状 POST /config/<ns>/check，用编辑器里的值、含 TLS；没连上且原因是证书问题时结果旁一键
 *  「跳过 TLS 证书校验并重测」）/ 保存（按 id 合并写回列表：savedListWrite 先取最新列表再 upsert，不拿打开编辑器时的旧快照整份覆盖）/
 *   保存并使用（同一次 PUT 里带上运行键 + activeEntryId + lastUsedAt；沿用的音频现值口径对不上条目协议时另给警告 toast、协议变了又没存全配方时
 *   回列表后出「应用推荐配方」提示，同列表「使用」）/ 删除（Popconfirm；只删列表，不动运行键，删的正是使用中记录的那条时清空记录）；
 *   校验：名称 + WS 地址（ws:// / wss://）或端点 + 模型名必填，
 *   错误用行 meta 红字，保存禁用；
 * - 右侧解释面板：挂载时 setFallback({title: 编辑器标题, text: 一句话说明})，卸载时恢复之前的兜底。
 * 视图 ModelEntryEditorView 纯 props（单测静态渲染），容器 ModelEntryEditor 持有草稿与请求。
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { LeftOutlined } from '@ant-design/icons';
import { Alert, AutoComplete, Button, Input, Popconfirm, Select, Spin, Tag, message } from 'antd';
import { useQueryClient } from '@tanstack/react-query';
import { useConfig, useConfigCheck } from '../../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useMessages, type Messages } from '../../../i18n/messages';
import { useSettingsHelp } from '../../../store/settingsHelp';
import type { ConfigCheckResult, ConfigNamespaceDescriptor } from '../../../types/api';
import { SettingRow } from '../compact';
import { BRAIN_PROVIDERS, protocolOf, providerById, type BrainProviderId } from './brainProviders';
import { VOICE_PROVIDERS, dialectSelectable, isBase64SemanticDialect, isTlsCertificateProblem, voiceProviderById, type VoiceProviderId } from './voiceProviders';
import { useRecipeSuggestion } from './recipeSuggestion';
import { applyVoicePreset, duplicateVoiceEntry, existingEntryPlan, presetDraft, voicePresetById, voicePresets, type VoicePresetId } from './voicePresets';
import { useVoicePresetLabels } from '../../../ext/voice-presets';
import { useLocale, type Locale } from '../../../i18n/locale';
import { activationPlan, removalPlan, useSavedListCommit, type SavedListCommit } from './savedListWrite';
import {
  AUDIO_NOTICE_SECONDS,
  BRAIN_NAMESPACE,
  ROLE_NAMESPACE,
  STANDALONE_CHOICES,
  TLS_CHOICES,
  brainRuntimeOf,
  gptLiveEndpointFromBrainEndpoint,
  activationPayload,
  applyProviderPreset,
  applyVoiceProviderPreset,
  blankEntry,
  entryProfileId,
  entryWireDialect,
  entryRecipeFieldsOf,
  entryValid,
  isActiveEntry,
  isVoiceEntry,
  maskSecret,
  missingRecipeFields,
  newEntryId,
  normalizeEntry,
  providerOfEntry,
  recipeSuggestionOf,
  recipeSummary,
  runtimeRecipeOf,
  savedEntriesOf,
  settleEntrySettings,
  showsStandaloneRow,
  staleAudioNotice,
  standaloneChoiceOf,
  standaloneSettingOf,
  tlsChoiceOf,
  tlsSettingOf,
  validateEntry,
  voiceProviderOfEntry,
  withDialect,
  withoutRecipe,
  writableActivation,
  type EntryErrors,
  type ModelRole,
  type SavedBrainModel,
  type SavedEntry,
  type SavedVoiceEndpoint,
  type StandaloneChoice,
  type TlsChoice,
} from './savedModels';
import './models.css';

export type EditorMode = 'new' | 'edit';
export type CheckOutcome = ConfigCheckResult | { error: string };

/**
 * 字段控件统一挂的类名：输入框 / 下拉 / 可输入下拉一律占满字段控件列（列宽 = models.css 的 --cpm-model-field-width），
 * 只读徽标与配方摘要也从同一条左缘起排——手册截图反馈（12-01）：服务商下拉比上下输入框窄、右对齐，左缘对不齐。
 */
export const EDITOR_FIELD_CLASS = 'cpm-model-field';
/** 标题行「从预设填入」下拉的宽度（px；在标题行里，不在字段控件列里）。 */
export const EDITOR_PRESET_WIDTH = 220;

/** 前台「服务商」下拉的选项（每个选项包一层 data-option，单测按它定位）。 */
export function voiceProviderOptions(t: Messages['settings']['modelsPanel']): Array<{ value: VoiceProviderId; label: ReactNode }> {
  return VOICE_PROVIDERS.map((preset) => ({ value: preset.id, label: <span data-option={preset.id}>{t.voice.providers[preset.id]}</span> }));
}

/** 顶部标题：新增 → 「新增前台语音模型」；编辑 → 「编辑 · 名称」。 */
export function editorTitle(role: ModelRole, mode: EditorMode, label: string, t: Messages['settings']['modelsPanel']['editor']): string {
  if (mode === 'edit') return t.editTitle(label);
  return role === 'voice' ? t.newVoice : t.newBrain;
}

/**
 * 编辑器顶部「从预设填入」的选项（显示名取预设自带的当前语言 label）。
 * 本发行没带预设时是空数组——下拉框本身也就不渲染（见下面 onApplyPreset 那段）。
 */
export function presetOptions(locale: Locale): Array<{ value: VoicePresetId; label: string }> {
  return voicePresets().map((preset) => ({ value: preset.id, label: preset.words(locale).label }));
}

/**
 * 测试连接结果旁要不要给「跳过 TLS 证书校验并重测」：前台草稿（MiniCPM-o 5.5 / GPT-Live 都读这个开关）、还没选「跳过」、这次没连上且原因是
 * 证书问题（自签 / 内网 CA；请求本身失败时看错误原文）。选了「跳过」再失败就不再给（跳过校验仍连不上就不是证书的事）。
 */
export function certRetryable(draft: SavedEntry, result: CheckOutcome | undefined): boolean {
  if (result === undefined || !isVoiceEntry(draft) || tlsChoiceOf(draft) === 'skip') return false;
  return 'error' in result ? isTlsCertificateProblem(result.error) : !result.ok && isTlsCertificateProblem(result.detail);
}

/** 保存 / 测试连接前的前台草稿收尾（settleEntrySettings：非 v4 不存 standalone、GPT-Live 不存 MiniCPM-o 5.5 专属项；后台条目原样）。 */
export function settleDraft(entry: SavedEntry): SavedEntry {
  return isVoiceEntry(entry) ? settleEntrySettings(entry) : entry;
}

/** 条目存了至少一项配方（配方行的「清除配方」才有意义）。 */
export function entryHasRecipe(entry: SavedVoiceEndpoint): boolean {
  return missingRecipeFields(entry).length < entryRecipeFieldsOf(entry).length;
}

/**
 * 「记下当前配方」写回草稿的结果：先清掉条目里旧的配方项，再把运行键此刻的值记一遍。
 * 解码策略记不记跟着「使用」时真写出去的协议走（entryWireDialect），不看条目存着的 dialect 字段——读出侧
 * （entryRecipeFieldsOf / 配方摘要）按的就是 wire 协议，两边不同源的话，存着历史协议 / 没存协议的旧条目
 * 会被算上解码策略这一项却永远记不上，摘要一直报「配方未记录」，再点也消不掉。
 */
export function snapshotRecipeOf(entry: SavedVoiceEndpoint, descriptor: ConfigNamespaceDescriptor | undefined): SavedVoiceEndpoint {
  return { ...withoutRecipe(entry), ...runtimeRecipeOf(descriptor, { v4: isBase64SemanticDialect(entryWireDialect(entry)) }) };
}

export interface ModelEntryEditorViewProps {
  role: ModelRole;
  mode: EditorMode;
  /** 标题里显示的名字（编辑时用进入编辑器时的名字，不随输入变）。 */
  title: string;
  draft: SavedEntry;
  /** 要显示的校验错误（容器按 touched / 点过保存过滤）。 */
  errors: EntryErrors;
  /** 密钥输入框里的内容（与草稿里已保存的明文分开：已保存时只给脱敏占位）。 */
  secretTyped: string;
  canSave: boolean;
  saving: boolean;
  checking: boolean;
  checkResult?: CheckOutcome;
  /** 前台条目正是运行键当前指向的那条（编辑已有条目时）：配方行出「记下当前配方」。 */
  canSnapshotRecipe?: boolean;
  /** 「记下当前配方」：把运行键里的配方快照进草稿（容器实现）。 */
  onSnapshotRecipe?: () => void;
  onPatch: (patch: Partial<SavedVoiceEndpoint> & Partial<SavedBrainModel>) => void;
  onProviderChange: (id: BrainProviderId) => void;
  onVoiceProviderChange: (id: VoiceProviderId) => void;
  onSecretChange: (value: string) => void;
  onClearSecret: () => void;
  onBlur: (field: string) => void;
  onBack: () => void;
  onCheck: () => void;
  onSave: () => void;
  onSaveAndUse: () => void;
  /** 编辑已有条目时才有。 */
  onDelete?: () => void;
  /** 测试连接没连上且原因是证书问题时（certRetryable）：一键勾上「跳过 TLS 证书校验」并重测；不给 = 不出按钮。 */
  onRecheckWithTls?: () => void;
  /** 新增前台条目时：顶部「从预设填入」（不给 = 不出下拉）；presetId = 已填入的那个（下拉显示它）。 */
  onApplyPreset?: (id: VoicePresetId) => void;
  presetId?: VoicePresetId;
  /** 列表里与草稿同地址的另一条（新增时提示「已存在，直接使用」）；onUseDuplicate 不给 = 只提示。 */
  duplicate?: SavedVoiceEndpoint;
  onUseDuplicate?: () => void;
}

function ErrorMeta({ code, t }: { code: EntryErrors[string]; t: Messages['settings']['modelsPanel']['editor'] }) {
  if (code === undefined) return null;
  return (
    <span className="cpm-model-field-error" role="alert">
      {t.error[code]}
    </span>
  );
}

function CheckResultLine({ result, m, action }: { result: CheckOutcome; m: Messages; action?: ReactNode }) {
  const style = { padding: '4px 10px', fontSize: 12 };
  if ('error' in result) return <Alert className="cpm-model-editor-result" type="error" showIcon message={`${m.settings.namespacePanel.checkFailed}：${result.error}`} action={action} style={style} />;
  return (
    <Alert
      className="cpm-model-editor-result"
      data-ok={result.ok ? '1' : '0'}
      type={result.ok ? 'success' : 'warning'}
      showIcon
      message={result.ok ? `${m.settings.namespacePanel.connected(result.latencyMs)} · ${result.detail}` : `${m.settings.namespacePanel.notConnected}：${result.detail}`}
      action={action}
      style={style}
    />
  );
}

export function ModelEntryEditorView(props: ModelEntryEditorViewProps) {
  const { role, mode, title, draft, errors, secretTyped, canSave, saving, checking, checkResult, onPatch, onProviderChange, onVoiceProviderChange, onSecretChange, onClearSecret, onBlur, onBack, onCheck, onSave, onSaveAndUse, onDelete } = props;
  const { onRecheckWithTls, onApplyPreset, presetId, duplicate, onUseDuplicate, canSnapshotRecipe, onSnapshotRecipe } = props;
  const m = useMessages();
  const t = m.settings.modelsPanel;
  const te = t.editor;
  const f = te.fields;
  // 「从预设填入」的候选：本发行没带预设时是空数组，下拉框整个不渲染（§6「空值隐藏入口」）
  const presetChoices = presetOptions(useLocale());
  const busy = saving || checking;
  const voice = isVoiceEntry(draft) ? draft : undefined;
  const brain = isVoiceEntry(draft) ? undefined : draft;
  const savedSecret = voice !== undefined ? voice.backendToken : brain?.apiKey;
  const secretSaved = savedSecret !== undefined && savedSecret.trim() !== '';
  const providerId = brain !== undefined ? providerOfEntry(brain) : 'custom';
  const preset = providerById(providerId);
  const protocol = protocolOf(brain?.model);
  const voiceProviderId = voice !== undefined ? voiceProviderOfEntry(voice) : 'omni';
  const voicePreset = voiceProviderById(voiceProviderId);
  const gptLive = t.voice.gptLive;
  // 前台服务商各自的模型名 / 音色 / Token 说明（omni / moss-live 没有模型名 / 音色行，Token 用通用说明）
  const voiceProviderCopy =
    voiceProviderId === 'gpt-live' ? gptLive : voiceProviderId === 'gemini-live' ? t.voice.geminiLive : voiceProviderId === 'qwen-omni-realtime' ? t.voice.qwenOmni : undefined;
  const pinnedProfile = voice !== undefined ? entryProfileId(voice) : undefined;

  const secretRow = (label: string, help: string, dataKey: string): ReactNode => (
    <SettingRow
      data-key={dataKey}
      label={label}
      help={help}
      helpTitle={label}
      meta={
        secretSaved ? (
          <Button type="link" size="small" className="cpm-model-clear-secret" disabled={busy} onClick={onClearSecret} style={{ padding: 0, height: 'auto', fontSize: 12 }}>
            {te.clearSecret}
          </Button>
        ) : brain !== undefined && !preset.needsKey ? (
          <span className="cpm-model-readonly">{t.brain.noKeyHint}</span>
        ) : undefined
      }
      control={
        <Input.Password
          size="small"
          className={EDITOR_FIELD_CLASS}
          autoComplete="new-password"
          value={secretTyped}
          placeholder={secretSaved ? te.secretSaved(maskSecret(savedSecret)) : te.secretUnset}
          disabled={busy}
          onChange={(event) => onSecretChange(event.target.value)}
          aria-label={label}
        />
      }
    />
  );

  const noteRow = (
    <SettingRow
      data-key="note"
      label={f.note}
      help={f.noteHelp}
      control={<Input size="small" className={EDITOR_FIELD_CLASS} value={draft.note ?? ''} placeholder={te.placeholder.note} disabled={busy} onChange={(event) => onPatch({ note: event.target.value })} aria-label={f.note} />}
    />
  );

  const labelRow = (
    <SettingRow
      data-key="label"
      label={f.label}
      help={f.labelHelp}
      meta={<ErrorMeta code={errors.label} t={te} />}
      control={<Input size="small" className={EDITOR_FIELD_CLASS} value={draft.label} placeholder={te.placeholder.label} disabled={busy} onChange={(event) => onPatch({ label: event.target.value })} onBlur={() => onBlur('label')} aria-label={f.label} />}
    />
  );

  const fields: ReactNode =
    voice !== undefined ? (
      <>
        {labelRow}
        <SettingRow
          data-key="provider"
          label={f.provider}
          help={t.voice.providerHelp}
          meta={voiceProviderId === 'gpt-live' ? <span className="cpm-model-readonly cpm-model-provider-note">{gptLive.providerNote}</span> : undefined}
          control={
            <Select<VoiceProviderId>
              size="small"
              className={EDITOR_FIELD_CLASS}
              value={voiceProviderId}
              options={voiceProviderOptions(t)}
              disabled={busy}
              popupMatchSelectWidth={false}
              onChange={onVoiceProviderChange}
              aria-label={f.provider}
            />
          }
        />
        <SettingRow
          data-key="backendWsUrl"
          label={f.wsUrl}
          help={t.voice.wsUrlHelp[voiceProviderId]}
          meta={<ErrorMeta code={errors.backendWsUrl} t={te} />}
          control={<Input size="small" className={EDITOR_FIELD_CLASS} value={voice.backendWsUrl} placeholder={voicePreset.endpoint !== '' ? voicePreset.endpoint : te.placeholder.wsUrl} disabled={busy} onChange={(event) => onPatch({ backendWsUrl: event.target.value })} onBlur={() => onBlur('backendWsUrl')} aria-label={f.wsUrl} />}
        />
        {secretRow(f.token, voiceProviderCopy?.tokenHelp ?? f.tokenHelp, 'backendToken')}
        {/* 端点属性（MiniCPM-o 5.5 / GPT-Live 都读）：三态——沿用当前（老条目，不存）/ 跳过 / 不跳过；测试连接也按这里测 */}
        <SettingRow
          data-key="tlsInsecureSkipVerify"
          label={f.tls}
          help={f.tlsHelp}
          control={
            <Select<TlsChoice>
              size="small"
              className={EDITOR_FIELD_CLASS}
              value={tlsChoiceOf(voice)}
              options={TLS_CHOICES.map((choice) => ({ value: choice, label: <span data-option={choice}>{te.tlsOptions[choice]}</span> }))}
              disabled={busy}
              popupMatchSelectWidth={false}
              onChange={(choice) => onPatch({ tlsInsecureSkipVerify: tlsSettingOf(choice) })}
              aria-label={f.tls}
            />
          }
        />
        {voicePreset.models.length > 0 && (
          <SettingRow
            data-key="model"
            label={f.model}
            help={voiceProviderCopy?.modelHelp ?? gptLive.modelHelp}
            control={
              <AutoComplete
                size="small"
                className={EDITOR_FIELD_CLASS}
                value={voice.model ?? ''}
                options={voicePreset.models.map((model) => ({ value: model }))}
                placeholder={voicePreset.models[0] ?? te.placeholder.model}
                disabled={busy}
                onChange={(model) => onPatch({ model: String(model ?? '') })}
                aria-label={f.model}
              />
            }
          />
        )}
        {voicePreset.voices.length > 0 && (
          <SettingRow
            data-key="voice"
            label={gptLive.voice}
            help={voiceProviderCopy?.voiceHelp ?? gptLive.voiceHelp}
            control={
              <AutoComplete
                size="small"
                className={EDITOR_FIELD_CLASS}
                value={voice.voice ?? ''}
                options={voicePreset.voices.map((name) => ({ value: name }))}
                placeholder={voicePreset.voices[0] ?? gptLive.voicePlaceholder}
                disabled={busy}
                // 不按输入过滤（与模型名同口径）：已填 marin 时下拉仍列全部常见音色，方便换
                onChange={(name) => onPatch({ voice: String(name ?? '') })}
                aria-label={gptLive.voice}
              />
            }
          />
        )}
        {dialectSelectable(voicePreset) && (
          <SettingRow
            data-key="dialect"
            label={f.dialect}
            help={f.dialectHelp}
            control={
              <Select
                size="small"
                className={EDITOR_FIELD_CLASS}
                value={voice.dialect ?? voicePreset.dialects[0]}
                options={voicePreset.dialects.map((dialect) => ({ value: dialect, label: dialect }))}
                disabled={busy}
                popupMatchSelectWidth={false}
                onChange={(dialect) => onPatch({ dialect })}
                aria-label={f.dialect}
              />
            }
          />
        )}
        {entryWireDialect(voice) === 'semantic-v5' && (
          <SettingRow
            data-key="refAudioLang"
            label={f.refAudioLang}
            help={f.refAudioLangHelp}
            control={
              <Select<'zh' | 'en'>
                size="small"
                className={EDITOR_FIELD_CLASS}
                value={voice.refAudioLang ?? 'zh'}
                options={(['zh', 'en'] as const).map((language) => ({ value: language, label: <span data-option={language}>{f.refAudioLangOptions[language]}</span> }))}
                disabled={busy}
                popupMatchSelectWidth={false}
                onChange={(refAudioLang) => onPatch({ refAudioLang })}
                aria-label={f.refAudioLang}
              />
            }
          />
        )}
        {showsStandaloneRow(voice) && (
          // semantic-v4 / semantic-v5 支持；三态，新增或切换到支持的协议时定成开启（withDialect）
          <SettingRow
            data-key="standaloneEnabled"
            label={f.standalone}
            help={f.standaloneHelp}
            control={
              <Select<StandaloneChoice>
                size="small"
                className={EDITOR_FIELD_CLASS}
                value={standaloneChoiceOf(voice)}
                options={STANDALONE_CHOICES.map((choice) => ({ value: choice, label: <span data-option={choice}>{te.standaloneOptions[choice]}</span> }))}
                disabled={busy}
                popupMatchSelectWidth={false}
                onChange={(choice) => onPatch({ standaloneEnabled: standaloneSettingOf(choice) })}
                aria-label={f.standalone}
              />
            }
          />
        )}
        {voicePreset.supportsRecipe && (
          <SettingRow
            data-key="recipe"
            label={f.recipe}
            help={f.recipeHelp}
            control={
              <>
                <span className="cpm-model-readonly" data-checkpoint={pinnedProfile ?? ''} title={recipeSummary(voice, te)}>
                  {recipeSummary(voice, te)}
                </span>
                {/* 摘要可能很长（profile id 动辄 40+ 字）：按钮放在截断的摘要外面，始终可见 */}
                {canSnapshotRecipe === true && onSnapshotRecipe !== undefined && (
                  <Button type="link" size="small" data-action="snapshot-recipe" style={{ paddingInline: 0, flex: 'none' }} disabled={busy} onClick={onSnapshotRecipe}>
                    {te.snapshotRecipe}
                  </Button>
                )}
                {entryHasRecipe(voice) && (
                  <Button type="link" size="small" data-action="clear-recipe" style={{ paddingInline: 0, flex: 'none' }} disabled={busy} onClick={() => onPatch({ systemSegments: undefined, systemRefAudioPath: undefined, ttsPromptAudioPath: undefined, unitPolicy: undefined, decodingPolicy: undefined })}>
                    {te.clearRecipe}
                  </Button>
                )}
                {pinnedProfile !== undefined && (
                  <Button type="link" size="small" data-action="unpin-profile" style={{ paddingInline: 0, flex: 'none' }} disabled={busy} onClick={() => onPatch({ checkpointProfileId: undefined })}>
                    {te.unpinProfile}
                  </Button>
                )}
              </>
            }
          />
        )}
        {noteRow}
      </>
    ) : brain !== undefined ? (
      <>
        {labelRow}
        <SettingRow
          data-key="provider"
          label={f.provider}
          help={f.providerHelp}
          control={
            <Select<BrainProviderId>
              size="small"
              className={EDITOR_FIELD_CLASS}
              value={providerId}
              options={BRAIN_PROVIDERS.map((candidate) => ({ value: candidate.id, label: t.brain.providers[candidate.id] }))}
              disabled={busy}
              popupMatchSelectWidth={false}
              onChange={onProviderChange}
              aria-label={f.provider}
            />
          }
        />
        <SettingRow
          data-key="endpoint"
          label={f.endpoint}
          help={f.endpointHelp}
          meta={<ErrorMeta code={errors.endpoint} t={te} />}
          control={<Input size="small" className={EDITOR_FIELD_CLASS} value={brain.endpoint} placeholder={te.placeholder.endpoint} disabled={busy} onChange={(event) => onPatch({ endpoint: event.target.value })} onBlur={() => onBlur('endpoint')} aria-label={f.endpoint} />}
        />
        <SettingRow
          data-key="model"
          label={f.model}
          help={f.modelHelp}
          meta={<ErrorMeta code={errors.model} t={te} />}
          control={
            <AutoComplete
              size="small"
              className={EDITOR_FIELD_CLASS}
              value={brain.model}
              options={preset.models.map((model) => ({ value: model }))}
              placeholder={te.placeholder.model}
              disabled={busy}
              onChange={(model) => onPatch({ model: String(model ?? '') })}
              onBlur={() => onBlur('model')}
              aria-label={f.model}
            />
          }
        />
        {secretRow(f.apiKey, f.apiKeyHelp, 'apiKey')}
        <SettingRow
          data-key="protocol"
          label={f.protocol}
          help={t.brain.protocolHint}
          control={
            <Tag className="cpm-brain-protocol" data-protocol={protocol} color={protocol === 'anthropic' ? 'geekblue' : 'green'} style={{ margin: 0 }}>
              {t.brain.protocol[protocol]}
            </Tag>
          }
        />
        {noteRow}
      </>
    ) : null;

  return (
    <div className="cpm-model-editor" data-role={role} data-mode={mode}>
      <header className="cpm-model-editor-head">
        <Button type="link" size="small" className="cpm-model-editor-back" icon={<LeftOutlined style={{ fontSize: 10 }} />} onClick={onBack}>
          {te.back}
        </Button>
        <span className="cpm-model-editor-sep" aria-hidden>
          ›
        </span>
        <h3 className="cpm-model-editor-title">{title}</h3>
        {onApplyPreset !== undefined && voice !== undefined && presetChoices.length > 0 && (
          <Select<VoicePresetId>
            size="small"
            className="cpm-model-preset-fill"
            style={{ width: EDITOR_PRESET_WIDTH }}
            placeholder={t.presets.fill}
            {...(presetId !== undefined ? { value: presetId } : {})}
            options={presetChoices.map((option) => ({ value: option.value, label: <span data-option={option.value}>{option.label}</span> }))}
            disabled={busy}
            popupMatchSelectWidth={false}
            onChange={onApplyPreset}
            aria-label={t.presets.fill}
          />
        )}
      </header>
      <div className="cpm-model-editor-fields">{fields}</div>
      {duplicate !== undefined && (
        <Alert
          className="cpm-model-duplicate"
          data-duplicate={duplicate.id}
          type="info"
          showIcon
          message={t.presets.exists(duplicate.label)}
          description={onUseDuplicate !== undefined ? t.presets.existsDetail : undefined}
          action={
            onUseDuplicate !== undefined ? (
              <Button size="small" type="primary" className="cpm-model-use-duplicate" disabled={busy} onClick={onUseDuplicate}>
                {t.presets.useExisting}
              </Button>
            ) : undefined
          }
          style={{ padding: '6px 10px', fontSize: 12 }}
        />
      )}
      <footer className="cpm-model-editor-foot">
        <Button size="small" className="cpm-model-check" loading={checking} disabled={saving || !canSave} onClick={onCheck}>
          {m.common.testConnection}
        </Button>
        {/* 两个汉字的实心按钮 AntD 会自动插一个空格（「保 存」），和同排「测试连接」「保存并使用」字距不一：关掉（同账户卡片等处口径） */}
        <Button size="small" type="primary" autoInsertSpace={false} className="cpm-model-save" loading={saving} disabled={checking || !canSave} onClick={onSave}>
          {te.save}
        </Button>
        <Button size="small" className="cpm-model-save-use" loading={saving} disabled={checking || !canSave} onClick={onSaveAndUse}>
          {te.saveAndUse}
        </Button>
        <span className="cpm-model-editor-foot-spacer" />
        {onDelete !== undefined && (
          <Popconfirm title={te.deleteConfirm} okText={m.common.yes} cancelText={m.common.no} onConfirm={onDelete}>
            <Button size="small" danger type="text" className="cpm-model-delete" disabled={busy}>
              {te.delete}
            </Button>
          </Popconfirm>
        )}
        {checkResult !== undefined && (
          <CheckResultLine
            result={checkResult}
            m={m}
            action={
              onRecheckWithTls !== undefined && certRetryable(draft, checkResult) ? (
                <Button size="small" type="primary" className="cpm-model-tls-recheck" disabled={busy} onClick={onRecheckWithTls}>
                  {te.tlsRecheck}
                </Button>
              ) : undefined
            }
          />
        )}
      </footer>
    </div>
  );
}

export interface ModelEntryEditorProps {
  role: ModelRole;
  /** 编辑已有条目的 id；缺省新增。 */
  id?: string;
  /** 新增前台条目时按这个预设预填（列表标题行「一键添加」）；只预填，不写运行键。 */
  presetId?: VoicePresetId;
  onBack: () => void;
}

type Patch = Partial<SavedVoiceEndpoint> & Partial<SavedBrainModel>;

/** 把密钥输入框里的内容合进草稿（输入非空覆盖已保存的明文；为空沿用草稿里的）。 */
export function withTypedSecret(draft: SavedEntry, typed: string): SavedEntry {
  if (typed === '') return draft;
  return isVoiceEntry(draft) ? { ...draft, backendToken: typed } : { ...draft, apiKey: typed };
}

export function ModelEntryEditor({ role, id, presetId, onBack }: ModelEntryEditorProps) {
  const m = useMessages();
  const te = m.settings.modelsPanel.editor;
  const locale = useLocale();
  // 各预设在当前语言的显示名（文案由预设自带）：草稿名称还是某个预设填的就跟着换，手填的名字不覆盖
  const presetLabels = useVoicePresetLabels();
  const namespace = ROLE_NAMESPACE[role];
  const queryClient = useQueryClient();
  const { data, isLoading, error } = useConfig(namespace);
  // 后台模型走某个兼容网关时，GPT-Live 默认按同一网关预填（官方地址配网关 Key 必 401）
  const brainConfig = useConfig(BRAIN_NAMESPACE);
  const brainRuntime = brainRuntimeOf(brainConfig.data);
  const gatewayEndpoint = role === 'voice' && !brainRuntime.endpointPlaceholder ? gptLiveEndpointFromBrainEndpoint(brainRuntime.endpoint) : undefined;
  const mutation = useSavedListCommit(role);
  const check = useConfigCheck(namespace);
  const setFallback = useSettingsHelp((state) => state.setFallback);
  const suggestRecipe = useRecipeSuggestion((state) => state.suggest);

  const entries = useMemo(() => savedEntriesOf(data, role), [data, role]);
  const existing = id !== undefined ? entries.find((entry) => entry.id === id) : undefined;
  const mode: EditorMode = existing !== undefined ? 'edit' : 'new';
  const initialPreset = role === 'voice' && existing === undefined ? voicePresetById(presetId) : undefined;
  // 初值：编辑 = 条目原样（没存的 TLS / standalone 显示「沿用当前」）；新增 = 空白草稿（TLS 校验证书），或「一键添加」的预设
  const initialDraft = (): SavedEntry => {
    if (existing !== undefined) return { ...existing };
    const fresh = newEntryId(role);
    return initialPreset !== undefined ? presetDraft(initialPreset, fresh, Date.now(), initialPreset.words(locale).label) : blankEntry(role, fresh, Date.now());
  };
  const [draft, setDraft] = useState<SavedEntry | undefined>(() => (data === undefined ? undefined : initialDraft()));
  const [appliedPreset, setAppliedPreset] = useState<VoicePresetId | undefined>(initialPreset?.id);
  const [secretTyped, setSecretTyped] = useState('');
  const [touched, setTouched] = useState<Readonly<Record<string, true>>>({});
  const [attempted, setAttempted] = useState(false);
  const [checkResult, setCheckResult] = useState<CheckOutcome>();
  // 配置面晚到（直接深链进编辑器）：数据到了再初始化草稿
  useEffect(() => {
    if (draft !== undefined || data === undefined) return;
    setDraft(initialDraft());
    // initialDraft 每次渲染都是新函数；只在数据到达、草稿还没初始化时跑一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, data, existing, role]);

  const title = editorTitle(role, mode, existing?.label ?? '', te);
  useEffect(() => {
    const previous = useSettingsHelp.getState().fallback;
    setFallback({ title, text: role === 'voice' ? te.fallbackVoice : te.fallbackBrain });
    return () => setFallback(previous);
  }, [title, role, te, setFallback]);

  if (isLoading && data === undefined) return <Spin style={{ display: 'block', margin: '48px auto' }} />;
  if (error || data === undefined || draft === undefined) {
    return <Alert type="error" showIcon message={m.settings.namespacePanel.loadFailed(namespace)} description={error !== null && error !== undefined ? String(error) : undefined} />;
  }

  const errors = validateEntry(role, draft);
  const visibleErrors: EntryErrors = attempted ? errors : Object.fromEntries(Object.entries(errors).filter(([key]) => touched[key] === true));
  const effective = withTypedSecret(draft, secretTyped);
  // 改协议走 withDialect：改选 semantic-v4 / semantic-v5 且 standalone 还没定 → 定成开启
  const patch = (changes: Patch): void =>
    setDraft((current) => {
      if (current === undefined) return current;
      const next = { ...current, ...changes } as SavedEntry;
      return isVoiceEntry(next) && changes.dialect !== undefined ? withDialect(next, changes.dialect) : next;
    });
  const markTouched = (field: string): void => setTouched((current) => (current[field] === true ? current : { ...current, [field]: true }));
  const fail = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
  // 新增时同地址已在列表里：提示「已存在，直接使用」（不拦保存——同一部署存两份不同配方也是正当用法）
  const duplicate = mode === 'new' && isVoiceEntry(draft) ? duplicateVoiceEntry(entries, draft) : undefined;

  const warnDropped = (commit: SavedListCommit): void => {
    if (commit.dropped > 0) void message.warning(m.settings.modelsPanel.list.dropped(commit.dropped), AUDIO_NOTICE_SECONDS);
  };
  const persist = (activate: boolean): void => {
    setAttempted(true);
    if (!entryValid(errors) || mutation.isPending) return;
    const now = Date.now();
    // 端点级设置按编辑器里看到的定下来再存（TLS 没勾 = 否、v4/v5 的 standalone 没动 = 开）
    const entry = normalizeEntry(settleDraft(effective), now);
    // 「保存」只按 id 合并进最新列表；「保存并使用」同列表「使用」：连同运行键 + activeEntryId + lastUsedAt 一次写入
    const plan = activate ? activationPlan(role, entry, now, { upsert: true }) : { ops: [{ kind: 'upsert' as const, entry }] };
    mutation.mutate(plan, {
      onSuccess: (commit) => {
        void message.success(activate ? m.settings.modelsPanel.list.activated(entry.label) : te.saved(entry.label));
        warnDropped(commit);
        // 音频口径提示 / 推荐配方提示按写入之前的最新运行键算，只提示、不改写
        if (activate && role === 'voice') {
          const audioNotice = staleAudioNotice(entry, commit.before, m.settings.modelsPanel.list);
          if (audioNotice !== undefined) void message.warning(audioNotice, AUDIO_NOTICE_SECONDS);
          // 回到列表后前台卡顶部出「应用推荐配方」（这次不需要就清掉旧提示）
          suggestRecipe(recipeSuggestionOf(entry, commit.before));
        }
        void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
        onBack();
      },
      onError: (failure) => void message.error(m.common.saveFailed(fail(failure))),
    });
  };
  const handleDelete = (): void => {
    if (existing === undefined || mutation.isPending) return;
    mutation.mutate(removalPlan(existing.id), {
      onSuccess: (commit) => {
        void message.success(te.deleted);
        warnDropped(commit);
        onBack();
      },
      onError: (failure) => void message.error(m.common.saveFailed(fail(failure))),
    });
  };
  // 测试连接用编辑器里的值（含「跳过 TLS 证书校验」）：草稿映射成运行键形状交给 POST /config/<ns>/check，不写库
  const runCheck = (target: SavedEntry): void => {
    setAttempted(true);
    if (!entryValid(validateEntry(role, target)) || check.isPending) return;
    setCheckResult(undefined);
    check.mutate(writableActivation(activationPayload(role, normalizeEntry(settleDraft(target), Date.now())), data), {
      onSuccess: (outcome) => setCheckResult(outcome),
      onError: (failure) => setCheckResult({ error: fail(failure) }),
    });
  };
  // 证书问题一键处理：「跳过 TLS 证书校验」选成「跳过」并马上按改后的草稿重测（不等 setDraft 生效）
  const recheckWithTls = (): void => {
    if (!isVoiceEntry(draft)) return;
    const next: SavedVoiceEndpoint = { ...draft, tlsInsecureSkipVerify: true };
    setDraft(next);
    runCheck(withTypedSecret(next, secretTyped));
  };
  const applyPreset = (presetKey: VoicePresetId): void => {
    const preset = voicePresetById(presetKey);
    if (preset === undefined) return;
    setAppliedPreset(preset.id);
    setCheckResult(undefined);
    setDraft((current) => (current !== undefined && isVoiceEntry(current) ? applyVoicePreset(current, preset, { label: preset.words(locale).label, presetLabels }) : current));
  };
  // 「已存在，直接使用」：从预设来的按预设补齐那条的空缺（存过的不改）再「使用」；手填的同地址直接「使用」那条
  const useDuplicate = (): void => {
    if (duplicate === undefined || mutation.isPending) return;
    const now = Date.now();
    const preset = voicePresetById(appliedPreset);
    const plan = preset !== undefined ? existingEntryPlan(duplicate, preset, now) : { entry: duplicate, changed: false };
    mutation.mutate(activationPlan('voice', plan.entry, now, { upsert: plan.changed }), {
      onSuccess: (commit) => {
        void message.success(m.settings.modelsPanel.list.activated(plan.entry.label));
        warnDropped(commit);
        const audioNotice = staleAudioNotice(plan.entry, commit.before, m.settings.modelsPanel.list);
        if (audioNotice !== undefined) void message.warning(audioNotice, AUDIO_NOTICE_SECONDS);
        suggestRecipe(recipeSuggestionOf(plan.entry, commit.before));
        void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
        onBack();
      },
      onError: (failure) => void message.error(m.settings.modelsPanel.list.activateFailed(fail(failure))),
    });
  };

  return (
    <ModelEntryEditorView
      role={role}
      mode={mode}
      title={title}
      draft={draft}
      errors={visibleErrors}
      secretTyped={secretTyped}
      canSave={entryValid(errors)}
      saving={mutation.isPending}
      checking={check.isPending}
      {...(checkResult !== undefined ? { checkResult } : {})}
      // 运行键此刻就是这条的配置时才能「记下当前配方」（看已保存的那份：草稿里改了地址，运行键仍属于这条）
      canSnapshotRecipe={role === 'voice' && existing !== undefined && isActiveEntry(role, existing, data)}
      onSnapshotRecipe={() => {
        setDraft((current) => (current !== undefined && isVoiceEntry(current) ? snapshotRecipeOf(current, data) : current));
        void message.info(te.recipeSnapshotted);
      }}
      onPatch={patch}
      onProviderChange={(next) => setDraft((current) => (current === undefined || isVoiceEntry(current) ? current : applyProviderPreset(current, next)))}
      onVoiceProviderChange={(next) =>
        setDraft((current) => (current !== undefined && isVoiceEntry(current) ? applyVoiceProviderPreset(current, next, gatewayEndpoint !== undefined ? { gptLiveEndpoint: gatewayEndpoint } : {}) : current))
      }
      onSecretChange={setSecretTyped}
      onClearSecret={() => {
        setSecretTyped('');
        patch(role === 'voice' ? { backendToken: undefined } : { apiKey: undefined });
      }}
      onBlur={markTouched}
      onBack={onBack}
      onCheck={() => runCheck(effective)}
      onSave={() => persist(false)}
      onSaveAndUse={() => persist(true)}
      {...(existing !== undefined ? { onDelete: handleDelete } : {})}
      onRecheckWithTls={recheckWithTls}
      {...(role === 'voice' && mode === 'new' ? { onApplyPreset: applyPreset } : {})}
      {...(appliedPreset !== undefined ? { presetId: appliedPreset } : {})}
      {...(duplicate !== undefined ? { duplicate, onUseDuplicate: useDuplicate } : {})}
    />
  );
}
