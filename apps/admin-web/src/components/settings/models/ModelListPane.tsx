/**
 * 设置 › 模型与端点 › 一级列表（ModelsPane 在 view=list 时渲染它，上方另有账户卡与就绪清单）：
 * 前台语音模型卡 + 后台任务模型卡（SavedModelListView）+ 更多模型能力（MoreModelsSection）。
 *
 * 取数与写入都在这里（视图 ModelListPaneView 纯 props，单测静态渲染）；写列表一律走 savedListWrite（先取最新、按 id 合并、串行）：
 * - 两个配置面 useConfig(o5-adapter / brain) + 就绪体检 + 前台会话链路 → savedListModelOf（条目已按 orderEntries 排好）；
 * - 「使用」（点整行或行内「使用」）= useSavedEntryActivation：运行键（只写条目里存了的）+ activeEntryId + 该条 lastUsedAt 同一次 PUT；
 *   成功 toast + 体检失效重拉；前台条目没存音频、沿用的音频现值口径对不上条目协议（staleAudioNotice）时再给一条警告 toast（只提示，不改写）；
 * - 行内「测试连通性」= POST /config/<ns>/check（条目映射成运行键形状，不写库），结果按条目 id 记在本地 state、显示在行内；
 * - 行内「删除」= removalPlan（从最新列表按 id 去掉；正是 activeEntryId 记的那条时一并清空记录，运行键不动）；
 * - 前台条目协议与「使用」之前的运行协议不同、又没存全配方（recipeSuggestionOf）→ 前台分区顶部一条可关的提示 +「应用推荐配方」：
 *   打开同一个「拉取原生配方」弹窗，按条目协议 / 地址预选配方（如 v4 地址的端点名 → 同名的 -zh-v4 配方），
 *   来源不在这里钉死：用配方来源目录里的默认来源（o5-adapter.recipeSources 配的那条），弹窗里仍可换；
 *   写入后默认把配方项记回这条条目（以后再「使用」它就整套恢复）。提示状态在 recipeSuggestion store（编辑器「保存并使用」也写它）；
 * - 一键配置（voicePresets.ts）：只在前台卡底栏放「⚡ 一键添加（预设）」（12-01 降权：有账户卡的部署走上方账户卡，预设是开发者入口）
 *   → onAddPreset 打开编辑器并预填（不写运行键）；
 *   列表里已有同地址的条目 → 确认气泡「直接使用」：按预设补齐那条的空缺（existingEntryPlan）后「使用」，补齐的条目同一次写回；
 * - 首次迁移：列表为空且运行键已配置 → importRuntimeEntry 生成一条「当前配置」写入列表（写之前在最新配置面上再确认一次仍为空），
 *   activeEntryId 还没记录时顺手记成它；按「配置面:版本」只做一次；
 * - 旧核心没有列表键：虚拟行的「编辑」打开该配置面的完整二级弹窗（useAdvancedSettings().open(ns, {tier:'all'})）。
 * 前台卡底栏放「拉取原生配方」（O5NativeRecipeAction，作用于运行键，与原来一致）；运行协议是 gpt-live 时不出（配方只对 MiniCPM-o 5.5）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Button, Spin, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { checkConfigNamespace, fetchHealthPrecheck } from '../../../api/admin';
import { useConfig } from '../../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useVoiceLink } from '../../../hooks/useVoiceLink';
import { useMessages } from '../../../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../../../types/api';
import { O5NativeRecipeAction } from '../../O5NativeRecipeAction';
import { O5RecipeModal, type O5RecipeApplied } from '../../o5-recipe/O5RecipeModal';
import { useAdvancedSettings } from '../compact';
import { MoreModelsSection } from './MoreModelsSection';
import { activeSuggestion, useRecipeSuggestion } from './recipeSuggestion';
import { SavedModelListView, savedListModelOf, type EntryCheckState, type SavedListModel } from './SavedModelList';
import { commitSavedList, removalPlan, useSavedEntryActivation, useSavedListCommit, type SavedListCommit } from './savedListWrite';
import {
  ACTIVE_ENTRY_KEY,
  AUDIO_NOTICE_SECONDS,
  BRAIN_NAMESPACE,
  ROLE_NAMESPACE,
  VOICE_NAMESPACE,
  activationPayload,
  activeEntryIdOf,
  activeEntryWritable,
  managedActiveIdOf,
  fieldLabelsOf,
  importRuntimeEntry,
  isVoiceEntry,
  normalizeEntry,
  recipeFieldsFromPreview,
  recipeSuggestionOf,
  savedEntriesOf,
  savedListRaw,
  staleAudioNotice,
  writableActivation,
  type ModelRole,
  type RecipeSuggestion,
  type SavedEntry,
  type SavedVoiceEndpoint,
} from './savedModels';
import { VoicePresetEntry } from './VoicePresetEntry';
import { existingEntryPlan, voicePresetById, type VoicePresetId } from './voicePresets';
import { voiceProviderOfDialect } from './voiceProviders';
import './models.css';

/** 前台分区顶部「应用推荐配方」提示的视图数据：提示本身 + 缺的配方项的字段名（当前语言）。 */
export interface RecipeNoticeModel {
  suggestion: RecipeSuggestion;
  fieldLabels: readonly string[];
}

export interface ModelListPaneViewProps {
  /** 某一面加载失败时为 undefined（容器在上方给 Alert）。 */
  voice?: SavedListModel;
  brain?: SavedListModel;
  /** 「更多模型能力」分区（容器传 <MoreModelsSection />，单测传纯视图）。 */
  more?: ReactNode;
  /** 前台卡底栏的「拉取原生配方」（缺省渲染 O5NativeRecipeAction；传 null 不渲染；运行协议是 gpt-live 时一律不渲染）。 */
  recipeAction?: ReactNode;
  /** 前台卡顶部的「应用推荐配方」提示（容器只在提示的条目仍是使用中时传）。 */
  recipeNotice?: RecipeNoticeModel;
  onApplyRecipe?: () => void;
  onDismissRecipe?: () => void;
  /** 一键配置入口（不给 = 不出）：打开编辑器并按预设预填 / 同地址已存在时直接使用那条。 */
  onAddPreset?: (id: VoicePresetId) => void;
  onUseExisting?: (entry: SavedVoiceEndpoint, id: VoicePresetId) => void;
  busyId?: string;
  deletingId?: string;
  /** 行内测试连通性的状态（按条目 id；前台 / 后台 id 前缀不同，共用一张表）。 */
  checks?: Readonly<Record<string, EntryCheckState>>;
  onAdd: (role: ModelRole) => void;
  onEdit: (role: ModelRole, id: string) => void;
  onUse: (role: ModelRole, entry: SavedEntry) => void;
  onCheck?: (role: ModelRole, entry: SavedEntry) => void;
  onDelete?: (role: ModelRole, entry: SavedEntry) => void;
  onEditRuntime: (role: ModelRole) => void;
}

export function ModelListPaneView({
  voice,
  brain,
  more,
  recipeAction,
  recipeNotice,
  onApplyRecipe,
  onDismissRecipe,
  onAddPreset,
  onUseExisting,
  busyId,
  deletingId,
  checks,
  onAdd,
  onEdit,
  onUse,
  onCheck,
  onDelete,
  onEditRuntime,
}: ModelListPaneViewProps) {
  const t = useMessages().settings.modelsPanel;
  const shared = {
    onAdd,
    onEdit,
    onUse,
    onEditRuntime,
    ...(onCheck !== undefined ? { onCheck } : {}),
    ...(onDelete !== undefined ? { onDelete } : {}),
    ...(busyId !== undefined ? { busyId } : {}),
    ...(deletingId !== undefined ? { deletingId } : {}),
    ...(checks !== undefined ? { checks } : {}),
  };
  // 配方只对 MiniCPM-o 5.5 协议：当前前台是第三方前台模型（GPT-Live / Gemini Live / Qwen-Omni Realtime / MOSS Live）时底栏不出「拉取原生配方」，也不出推荐配方提示
  const recipeSupported = voiceProviderOfDialect(voice?.dialect) === 'omni';
  const recipe = !recipeSupported ? null : recipeAction !== undefined ? recipeAction : <O5NativeRecipeAction />;
  const suggestion = recipeNotice?.suggestion;
  const notice =
    suggestion !== undefined && recipeSupported ? (
      <Alert
        className="cpm-model-recipe-switch"
        data-entry={suggestion.entryId}
        type="warning"
        showIcon
        closable
        {...(onDismissRecipe !== undefined ? { onClose: onDismissRecipe } : {})}
        message={t.list.recipeSwitchTitle(suggestion.label, suggestion.from, suggestion.to)}
        description={t.list.recipeSwitchDetail(recipeNotice?.fieldLabels ?? suggestion.missing, suggestion.from)}
        action={
          <Button size="small" type="primary" data-action="apply-recipe" onClick={onApplyRecipe}>
            {t.list.applyRecipe}
          </Button>
        }
        style={{ margin: '0 8px 8px' }}
      />
    ) : undefined;
  const presetProps = voice !== undefined && onAddPreset !== undefined && onUseExisting !== undefined ? { entries: voice.entries, onAddPreset, onUseExisting, ...(busyId !== undefined ? { busyId } : {}) } : undefined;
  return (
    <div className="cpm-model-list">
      {voice !== undefined && (
        <SavedModelListView
          model={voice}
          title={t.voice.title}
          description={t.voice.description}
          headerExtra={recipe}
          notice={notice}
          {...(presetProps !== undefined ? { presetAction: <VoicePresetEntry {...presetProps} /> } : {})}
          {...shared}
        />
      )}
      {brain !== undefined && <SavedModelListView model={brain} title={t.brain.title} description={t.brain.description} {...shared} />}
      {more}
    </div>
  );
}

/**
 * 首次迁移：按「配置面:版本」只发一次（失败也不在同一版本上重试）。写之前在最新配置面上再确认列表仍为空（别处刚存了一条就不导入），
 * activeEntryId 还没记录时一并记成导入的这条（它就是运行键当前指向的配置）。
 */
function useRuntimeImport(role: ModelRole, descriptor: ConfigNamespaceDescriptor | undefined, label: string): void {
  const queryClient = useQueryClient();
  const done = useRef<string>();
  useEffect(() => {
    if (descriptor === undefined) return;
    const key = `${descriptor.namespace}:${descriptor.version}`;
    if (done.current === key) return;
    const entry = importRuntimeEntry(role, descriptor, { label, now: Date.now() });
    if (entry === undefined) return;
    done.current = key;
    // 写之前在最新配置面上再确认：列表仍为空、运行键也没被账户提供方改写（代管来源不迁）
    const stillEmpty = (fresh: ConfigNamespaceDescriptor): boolean => savedListRaw(fresh, role).length === 0 && managedActiveIdOf(fresh) === undefined;
    void commitSavedList(queryClient, role, {
      ops: (fresh) => (stillEmpty(fresh) ? [{ kind: 'upsert', entry }] : []),
      values: (fresh) => (stillEmpty(fresh) && activeEntryIdOf(fresh) === '' && activeEntryWritable(fresh) ? { [ACTIVE_ENTRY_KEY]: entry.id } : {}),
    }).catch(() => undefined);
  }, [descriptor, role, label, queryClient]);
}

export interface ModelListPaneProps {
  onAdd: (role: ModelRole) => void;
  onEdit: (role: ModelRole, id: string) => void;
  /** 一键配置：打开前台编辑器并按预设预填（ModelsPane 切到 edit 视图）；不给 = 不出入口。 */
  onAddPreset?: (id: VoicePresetId) => void;
}

export function ModelListPane({ onAdd, onEdit, onAddPreset }: ModelListPaneProps) {
  const m = useMessages();
  const t = m.settings.modelsPanel.list;
  const queryClient = useQueryClient();
  const voice = useConfig(VOICE_NAMESPACE);
  const brain = useConfig(BRAIN_NAMESPACE);
  const voiceActivation = useSavedEntryActivation('voice');
  const brainActivation = useSavedEntryActivation('brain');
  const voiceCommit = useSavedListCommit('voice');
  const brainCommit = useSavedListCommit('brain');
  const precheck = useQuery({ queryKey: PRECHECK_QUERY_KEY, queryFn: fetchHealthPrecheck, retry: false, staleTime: 30_000 });
  const link = useVoiceLink();
  const openAdvanced = useAdvancedSettings((state) => state.open);
  const [deletingId, setDeletingId] = useState<string>();
  const [checks, setChecks] = useState<Readonly<Record<string, EntryCheckState>>>({});
  const suggestion = useRecipeSuggestion((state) => state.suggestion);
  const suggest = useRecipeSuggestion((state) => state.suggest);
  const dismissSuggestion = useRecipeSuggestion((state) => state.dismiss);
  // 一键「应用推荐配方」打开的弹窗是为哪条提示开的（关掉弹窗不清提示：用户可能只是先看看）
  const [recipeFor, setRecipeFor] = useState<RecipeSuggestion>();

  useRuntimeImport('voice', voice.data, t.currentConfig);
  useRuntimeImport('brain', brain.data, t.currentConfig);

  if (voice.data === undefined && brain.data === undefined && (voice.isLoading || brain.isLoading)) return <Spin style={{ display: 'block', margin: '48px auto' }} />;

  const fail = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
  const warnDropped = (commit: SavedListCommit): void => {
    if (commit.dropped > 0) void message.warning(t.dropped(commit.dropped), AUDIO_NOTICE_SECONDS);
  };
  /**
   * 「使用」一条条目（upsert = 条目有补齐、要连同写回列表）：音频口径 / 推荐配方提示都按写入之前的最新配置面算（写进去以后运行协议已变）；
   * 只提示，不改写。
   */
  const activate = (role: ModelRole, entry: SavedEntry, options: { upsert?: boolean } = {}): void => {
    const activation = role === 'voice' ? voiceActivation : brainActivation;
    if (activation.pendingId !== undefined) return;
    activation.activate(entry, options).then(
      (commit) => {
        void message.success(t.activated(entry.label));
        warnDropped(commit);
        if (role === 'voice') {
          const audioNotice = staleAudioNotice(entry, commit.before, t);
          if (audioNotice !== undefined) void message.warning(audioNotice, AUDIO_NOTICE_SECONDS);
          suggest(recipeSuggestionOf(entry, commit.before));
        }
        void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
      },
      (failure: unknown) => void message.error(t.activateFailed(fail(failure))),
    );
  };
  const handleUse = (role: ModelRole, entry: SavedEntry): void => activate(role, entry);
  // 一键配置遇到同地址的已有条目：按预设补齐它的空缺（存过的不改），有补齐就连同列表一次写入，再「使用」
  const handleUseExisting = (entry: SavedVoiceEndpoint, presetId: VoicePresetId): void => {
    const preset = voicePresetById(presetId);
    if (preset === undefined) return;
    const plan = existingEntryPlan(entry, preset, Date.now());
    activate('voice', plan.entry, { upsert: plan.changed });
  };
  const handleEditRuntime = (role: ModelRole): void => openAdvanced(ROLE_NAMESPACE[role], { tier: 'all' });
  // 行内测试连通性：条目映射成运行键形状交给 /check（不写库），结果按条目 id 记下来显示在行内
  const handleCheck = (role: ModelRole, entry: SavedEntry): void => {
    const descriptor = role === 'voice' ? voice.data : brain.data;
    setChecks((current) => ({ ...current, [entry.id]: { status: 'pending' } }));
    checkConfigNamespace(ROLE_NAMESPACE[role], writableActivation(activationPayload(role, entry), descriptor)).then(
      (result) => setChecks((current) => ({ ...current, [entry.id]: { status: 'done', result } })),
      (failure: unknown) => setChecks((current) => ({ ...current, [entry.id]: { status: 'error', message: fail(failure) } })),
    );
  };
  const handleDelete = (role: ModelRole, entry: SavedEntry): void => {
    const commit = role === 'voice' ? voiceCommit : brainCommit;
    setDeletingId(entry.id);
    commit.mutate(removalPlan(entry.id), {
      onSuccess: (result) => {
        void message.success(t.deleted(entry.label));
        warnDropped(result);
        setChecks(({ [entry.id]: _removed, ...rest }) => rest);
      },
      onError: (failure) => void message.error(t.deleteFailed(fail(failure))),
      onSettled: () => setDeletingId(undefined),
    });
  };

  // 推荐配方写进运行键：提示收掉；勾着「同时记到条目」就把配方项记回条目（在最新列表里找到那条、补上配方，按 id 合并写回）
  const handleRecipeApplied = (target: RecipeSuggestion, { recipe, groups, remember }: O5RecipeApplied): void => {
    dismissSuggestion();
    if (!remember) return;
    const patch = recipeFieldsFromPreview(recipe.fields, groups);
    if (Object.keys(patch).length === 0) return;
    const now = Date.now();
    voiceCommit.mutate(
      {
        ops: (fresh) => {
          const current = savedEntriesOf(fresh, 'voice').find((item) => item.id === target.entryId);
          return current !== undefined && isVoiceEntry(current) ? [{ kind: 'upsert', entry: normalizeEntry({ ...current, ...patch }, now) }] : [];
        },
      },
      {
        onSuccess: (result) => {
          if (Object.keys(result.written).length > 0) void message.success(t.recipeRemembered(target.label));
          warnDropped(result);
        },
        onError: (failure) => void message.error(t.recipeRememberFailed(fail(failure))),
      },
    );
  };

  const failed = [
    { namespace: VOICE_NAMESPACE, error: voice.error },
    { namespace: BRAIN_NAMESPACE, error: brain.error },
  ].filter((item) => item.error !== null && item.error !== undefined);
  const items = precheck.data?.items;
  const voiceModel = voice.error ? undefined : savedListModelOf({ role: 'voice', descriptor: voice.data, ...(items !== undefined ? { precheck: items } : {}), link }, m);
  const shown = activeSuggestion(suggestion, voiceModel?.activeId);
  const busyId = voiceActivation.pendingId ?? brainActivation.pendingId;
  return (
    <>
      {failed.map((item) => (
        <Alert key={item.namespace} type="error" showIcon message={m.settings.namespacePanel.loadFailed(item.namespace)} description={String(item.error)} />
      ))}
      <ModelListPaneView
        {...(voiceModel !== undefined ? { voice: voiceModel } : {})}
        {...(brain.error ? {} : { brain: savedListModelOf({ role: 'brain', descriptor: brain.data, ...(items !== undefined ? { precheck: items } : {}) }, m) })}
        more={<MoreModelsSection />}
        {...(shown !== undefined ? { recipeNotice: { suggestion: shown, fieldLabels: fieldLabelsOf(voice.data, shown.missing) } } : {})}
        onApplyRecipe={() => shown !== undefined && setRecipeFor(shown)}
        onDismissRecipe={dismissSuggestion}
        {...(onAddPreset !== undefined ? { onAddPreset, onUseExisting: handleUseExisting } : {})}
        {...(busyId !== undefined ? { busyId } : {})}
        {...(deletingId !== undefined ? { deletingId } : {})}
        checks={checks}
        onAdd={onAdd}
        onEdit={onEdit}
        onUse={handleUse}
        onCheck={handleCheck}
        onDelete={handleDelete}
        onEditRuntime={handleEditRuntime}
      />
      {recipeFor !== undefined && (
        <O5RecipeModal
          prefer={{ dialect: recipeFor.to, backendWsUrl: recipeFor.backendWsUrl, label: recipeFor.label }}
          // 列表由配置文件提供（只读）时记不回去，不出「同时记到条目」
          {...(voiceModel?.state === 'editable' ? { rememberLabel: recipeFor.label } : {})}
          onApplied={(applied) => handleRecipeApplied(recipeFor, applied)}
          onClose={() => setRecipeFor(undefined)}
        />
      )}
    </>
  );
}
