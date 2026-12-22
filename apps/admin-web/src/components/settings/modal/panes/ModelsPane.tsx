/**
 * 设置 › 模型与端点（列表态自上而下）：账户卡（ext/account 的 SettingsCard 挂点，没装账户提供方时整体不出）→
 * 就绪清单一行摘要（只在未全绿时出：有必需项缺失或待处理项；同一张 SetupChecklist、同一体检缓存；
 * 「展开」= 关掉设置弹窗、打开就绪中心抽屉看全量体检（X1 / 08-01：清单不再就地展开，避免与就绪中心重复）；「运行引导」照旧）
 * + 一级「已配置列表」（ModelListPane：前台 / 后台两个分区 + 更多模型能力）；点「新增」/「编辑」时中栏整体切换成就地二级编辑器
 * （ModelEntryEditor，顶部「‹ 模型与端点 › …」返回），不再叠弹窗。view 是本地 state：{kind:'list'} | {kind:'edit', role, id?, presetId?}
 * （presetId = 列表「⚡ 一键添加（预设）」：新增前台条目并按预设预填，见 models/voicePresets.ts）。
 * 右侧解释面板的兜底：列表态显示本分组的标题 + 描述；编辑器挂载时换成自己的标题与一句话说明（它自己 setFallback / 卸载恢复）。
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSetupChecklist } from '../../../../hooks/useSetupChecklist';
import { useMessages } from '../../../../i18n/messages';
import { openReadiness } from '../../../../store/readiness';
import { useSettingsHelp } from '../../../../store/settingsHelp';
import { closeSettings } from '../../../../store/settingsModal';
import { SetupChecklist } from '../../../setup/SetupChecklist';
import { ONBOARDING_RESTART_PATH } from '../../settingsSections';
import { AccountSettingsCard } from '../../../../ext/account';
import { ModelEntryEditor } from '../../models/ModelEntryEditor';
import { ModelListPane } from '../../models/ModelListPane';
import type { ModelRole } from '../../models/savedModels';
import type { VoicePresetId } from '../../models/voicePresets';
import type { PaneProps } from './paneProps';

/** 清单是否要出：体检已到，且不是「必需项全就绪、没有待处理」的平静态。 */
export function checklistVisible(summary: { loaded: boolean; readyToStart: boolean; attention: readonly unknown[] }): boolean {
  return summary.loaded && !(summary.readyToStart && summary.attention.length === 0);
}

export type ModelsView = { kind: 'list' } | { kind: 'edit'; role: ModelRole; id?: string; presetId?: VoicePresetId };

export function ModelsPane({ section }: PaneProps) {
  const m = useMessages();
  const navigate = useNavigate();
  const summary = useSetupChecklist();
  const setFallback = useSettingsHelp((state) => state.setFallback);
  const [view, setView] = useState<ModelsView>({ kind: 'list' });

  // 列表态的解释面板兜底 = 本分组标题 + 描述；离开分组时清掉
  useEffect(() => {
    if (view.kind !== 'list') return;
    setFallback({ title: section.label, ...(section.description !== '' ? { text: section.description } : {}) });
  }, [view.kind, section.label, section.description, setFallback]);
  useEffect(() => () => setFallback(null), [setFallback]);

  const rerunGuide = (): void => {
    closeSettings();
    void navigate(ONBOARDING_RESTART_PATH);
  };
  // 一次只开一层：先关设置弹窗，再开就绪中心
  const openCenter = (): void => {
    closeSettings();
    openReadiness();
  };
  const backToList = (): void => setView({ kind: 'list' });

  if (view.kind === 'edit') {
    return (
      <ModelEntryEditor
        key={`${view.role}:${view.id ?? 'new'}:${view.presetId ?? ''}`}
        role={view.role}
        {...(view.id !== undefined ? { id: view.id } : {})}
        {...(view.presetId !== undefined ? { presetId: view.presetId } : {})}
        onBack={backToList}
      />
    );
  }
  return (
    <div className="cpm-model-list">
      <AccountSettingsCard />
      {checklistVisible(summary) && (
        <div data-anchor="checklist">
          <SetupChecklist summary={summary} variant="card" dense title={m.settings.setup.checklistTitle} onRunGuide={rerunGuide} onExpand={openCenter} />
        </div>
      )}
      <ModelListPane onAdd={(role) => setView({ kind: 'edit', role })} onEdit={(role, id) => setView({ kind: 'edit', role, id })} onAddPreset={(presetId) => setView({ kind: 'edit', role: 'voice', presetId })} />
    </div>
  );
}
