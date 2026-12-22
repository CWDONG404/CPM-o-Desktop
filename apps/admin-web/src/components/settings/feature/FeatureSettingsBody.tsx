/**
 * 功能页设置抽屉的内容（FeatureSettingsDrawer 的 body；单测静态渲染这一层——antd Drawer 在服务端渲染里不出内容）：
 * 左栏 = NamespaceGroupPane（与设置弹窗同一套组标题行 +「高级设置（N）」+ 紧凑行，改完即存），右栏 = SettingsHelpPanel（悬停 / 聚焦任一行的说明；
 * 没有悬停时显示兜底 = 功能页抽屉标题 + 一句说明，prop 传入，不写全局 store）。窄屏收起右栏，改在左栏顶部显示那一句说明（feature-settings.css）。
 *
 * - 分组：本页契约里注册表实际有的面（featureGroups.availableNamespacesOf）；一个都没有 → 空态；注册表读不到 → LoadError + 重试；
 * - 落点（featureGroups.featureFocusPlacement，与设置弹窗同口径）：常用档字段交给该组的行滚动高亮；高级 / 锁定档字段开二级弹窗定位；
 *   只给配置面 → 滚到该组并闪一下（useGroupScroll）；
 * - 二级「高级设置」弹窗的宿主（AdvancedSettingsHost）平时只挂在设置弹窗里：设置弹窗没开时这里挂一个，开着时（极少见）不挂第二个。
 */
import { useEffect, useMemo, useRef } from 'react';
import { Empty, Skeleton } from 'antd';
import { useConfigRegistry } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import { useAdvancedSettings } from '../../../store/advancedSettings';
import { useSettingsModal } from '../../../store/settingsModal';
import { LoadError } from '../../LoadState';
import { AdvancedSettingsHost, COMPACT_THEME_STYLE } from '../compact';
import { NamespaceGroupPane } from '../modal/NamespaceGroupPane';
import { SettingsHelpPanel } from '../modal/SettingsHelpPanel';
import type { SettingsFeature } from '../pageHomes';
import { availableNamespacesOf, featureFocusPlacement, featureGroupDefs, groupToScroll } from './featureGroups';
import type { FeatureSettingsFocus } from './featureSettingsUrl';
import { useGroupScroll } from './useGroupScroll';
import '../modal/settings-modal.css';
import './feature-settings.css';

export interface FeatureSettingsBodyProps {
  feature: SettingsFeature;
  focus?: FeatureSettingsFocus;
  /** 抽屉标题（解释面板兜底的标题）。 */
  title: string;
  /** 一句说明（解释面板兜底的正文；窄屏显示在左栏顶部）。 */
  description: string;
}

export function FeatureSettingsBody({ feature, focus, title, description }: FeatureSettingsBodyProps) {
  const t = useMessages().pageSettings;
  const { data: registry, isLoading, error, refetch } = useConfigRegistry();
  const settingsModalOpen = useSettingsModal((state) => state.open);
  const namespaces = useMemo(() => availableNamespacesOf(feature, registry ?? []), [feature, registry]);
  const groups = useMemo(() => featureGroupDefs(namespaces, t), [namespaces, t]);
  const placement = useMemo(() => featureFocusPlacement(focus, namespaces, registry ?? []), [focus, namespaces, registry]);
  const fallback = useMemo(() => ({ title, ...(description !== '' ? { text: description } : {}) }), [title, description]);
  const mainRef = useRef<HTMLDivElement>(null);
  useGroupScroll(mainRef, groupToScroll(placement, namespaces));

  // 高级 / 锁定档字段：开二级弹窗并定位（同一个落点只开一次；用户关掉二级弹窗后不会再弹）
  const advanced = placement?.kind === 'advanced' ? placement : undefined;
  const advancedNamespace = advanced?.namespace;
  const advancedField = advanced?.field;
  const advancedTier = advanced?.tier;
  useEffect(() => {
    if (advancedNamespace === undefined || advancedField === undefined || advancedTier === undefined) return;
    useAdvancedSettings.getState().open(advancedNamespace, { tier: advancedTier, focusField: advancedField });
  }, [advancedNamespace, advancedField, advancedTier]);

  let content;
  if (isLoading && registry === undefined) content = <Skeleton active title={{ width: 160 }} paragraph={{ rows: 4 }} />;
  else if (error != null && registry === undefined) content = <LoadError title={t.registry} error={error} onRetry={() => void refetch()} />;
  else if (groups.length === 0) content = <Empty className="cpm-feature-settings-empty" image={Empty.PRESENTED_IMAGE_SIMPLE} description={t.empty} />;
  else content = <NamespaceGroupPane groups={groups} {...(placement?.kind === 'pane' ? { focus: placement.focus } : {})} />;

  return (
    <div className="cpm-feature-settings" data-feature={feature} style={COMPACT_THEME_STYLE}>
      <div className="cpm-feature-settings-main" ref={mainRef}>
        <p className="cpm-feature-settings-intro">{description}</p>
        {content}
      </div>
      <SettingsHelpPanel className="cpm-feature-settings-side" fallback={fallback} />
      {!settingsModalOpen && <AdvancedSettingsHost />}
    </div>
  );
}
