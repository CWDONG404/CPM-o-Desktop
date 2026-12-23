/**
 * 设置 › 模型与端点 › 一级列表（ModelsPane 在 view=list 时渲染它，上方另有账户卡与就绪清单）：
 * 前台语音模型卡 + 后台任务模型卡（SavedModelListView）+ 更多模型能力（MoreModelsSection）。
 *
 * 取数与写入都在这里（视图 ModelListPaneView 纯 props，单测静态渲染）；写列表一律走 savedListWrite（先取最新、按 id 合并、串行）：
 * - 两个配置面 useConfig(o5-adapter / brain) + 就绪体检 + 前台会话链路 → savedListModelOf（条目已按 orderEntries 排好）；
 * - 「使用」（点整行或行内「使用」）= useSavedEntryActivation：运行键（只写条目里存了的）+ activeEntryId + 该条 lastUsedAt 同一次 PUT；
 *   成功 toast + 体检失效重拉；
 * - 行内「测试连通性」= POST /config/<ns>/check（条目映射成运行键形状，不写库），结果按条目 id 记在本地 state、显示在行内；
 * - 行内「删除」= removalPlan（从最新列表按 id 去掉；正是 activeEntryId 记的那条时一并清空记录，运行键不动）；
 * - 一键配置（voicePresets.ts）：只在前台卡底栏放「⚡ 一键添加（预设）」（12-01 降权：有账户卡的部署走上方账户卡，预设是开发者入口）
 *   → onAddPreset 打开编辑器并预填（不写运行键）；
 *   列表里已有同地址的条目 → 确认气泡「直接使用」：按预设补齐那条的空缺（existingEntryPlan）后「使用」，补齐的条目同一次写回；
 * - 首次迁移：列表为空且运行键已配置 → importRuntimeEntry 生成一条「当前配置」写入列表（写之前在最新配置面上再确认一次仍为空），
 *   activeEntryId 还没记录时顺手记成它；按「配置面:版本」只做一次；
 * - 旧核心没有列表键：虚拟行的「编辑」打开该配置面的完整二级弹窗（useAdvancedSettings().open(ns, {tier:'all'})）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, Spin, message } from 'antd';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { checkConfigNamespace, fetchHealthPrecheck } from '../../../api/admin';
import { useConfig } from '../../../hooks/useConfig';
import { PRECHECK_QUERY_KEY } from '../../../hooks/useSetupChecklist';
import { useVoiceLink } from '../../../hooks/useVoiceLink';
import { useMessages } from '../../../i18n/messages';
import type { ConfigNamespaceDescriptor } from '../../../types/api';
import { useAdvancedSettings } from '../compact';
import { MoreModelsSection } from './MoreModelsSection';
import { SavedModelListView, savedListModelOf, type EntryCheckState, type SavedListModel } from './SavedModelList';
import { commitSavedList, removalPlan, useSavedEntryActivation, useSavedListCommit, type SavedListCommit } from './savedListWrite';
import {
  ACTIVE_ENTRY_KEY,
  NOTICE_SECONDS,
  BRAIN_NAMESPACE,
  ROLE_NAMESPACE,
  VOICE_NAMESPACE,
  activationPayload,
  activeEntryIdOf,
  activeEntryWritable,
  managedActiveIdOf,
  importRuntimeEntry,
  savedEntriesOf,
  savedListRaw,
  writableActivation,
  type ModelRole,
  type SavedEntry,
  type SavedVoiceEndpoint,
} from './savedModels';
import { VoicePresetEntry } from './VoicePresetEntry';
import { existingEntryPlan, voicePresetById, type VoicePresetId } from './voicePresets';
import './models.css';

export interface ModelListPaneViewProps {
  /** 某一面加载失败时为 undefined（容器在上方给 Alert）。 */
  voice?: SavedListModel;
  brain?: SavedListModel;
  /** 「更多模型能力」分区（容器传 <MoreModelsSection />，单测传纯视图）。 */
  more?: ReactNode;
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
  const presetProps = voice !== undefined && onAddPreset !== undefined && onUseExisting !== undefined ? { entries: voice.entries, onAddPreset, onUseExisting, ...(busyId !== undefined ? { busyId } : {}) } : undefined;
  return (
    <div className="cpm-model-list">
      {voice !== undefined && (
        <SavedModelListView
          model={voice}
          title={t.voice.title}
          description={t.voice.description}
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

  useRuntimeImport('voice', voice.data, t.currentConfig);
  useRuntimeImport('brain', brain.data, t.currentConfig);

  if (voice.data === undefined && brain.data === undefined && (voice.isLoading || brain.isLoading)) return <Spin style={{ display: 'block', margin: '48px auto' }} />;

  const fail = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure));
  const warnDropped = (commit: SavedListCommit): void => {
    if (commit.dropped > 0) void message.warning(t.dropped(commit.dropped), NOTICE_SECONDS);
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

  const failed = [
    { namespace: VOICE_NAMESPACE, error: voice.error },
    { namespace: BRAIN_NAMESPACE, error: brain.error },
  ].filter((item) => item.error !== null && item.error !== undefined);
  const items = precheck.data?.items;
  const voiceModel = voice.error ? undefined : savedListModelOf({ role: 'voice', descriptor: voice.data, ...(items !== undefined ? { precheck: items } : {}), link }, m);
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
    </>
  );
}
