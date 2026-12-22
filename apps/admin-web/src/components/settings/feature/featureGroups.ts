/**
 * 功能页设置抽屉的分组与落点（纯函数，无 React；FeatureSettingsBody 与单测共用）。
 *
 * - 分组：FEATURE_SETTINGS_NAMESPACES[feature] 里注册表实际有的面，按契约顺序（注册表没有的跳过——插件没启用时不出一张红色加载失败卡）；
 *   能力页三个面各带一条附注（逐工具开关 / 档位 / 待审核在本页哪个标签），悬停组标题时并进右侧解释面板。
 *   这几个面在设置弹窗里也没有特殊 enumLabels / lead（对照 TasksPane / DataPane / DiagnosticsPane），这里同样不加。
 * - 落点（与设置弹窗 SettingsModalBody 同口径，复用 settingsSections.fieldPlacementOf / advancedTierOf）：
 *   字段是常用档 → 交给该组的行滚动高亮（pane）；高级 / 锁定档 → 打开二级「高级设置」弹窗并定位（advanced，抽屉里滚到该组）；
 *   只给配置面 / 字段不在该面里 → 滚到该组（group）；落在第一组时不用滚（本来就在顶上）。
 */
import type { Messages } from '../../../i18n/messages';
import type { NamespaceGroupDef, SettingsFocus } from '../modal/NamespaceGroupPane';
import { FEATURE_SETTINGS_NAMESPACES, type SettingsFeature } from '../pageHomes';
import { advancedTierOf, fieldPlacementOf } from '../settingsSections';
import type { FeatureSettingsFocus } from './featureSettingsUrl';

type PageSettingsText = Messages['pageSettings'];

/** 带附注的配置面 → 文案键（pageSettings.notes.<key>）。 */
const NOTE_KEYS: Readonly<Record<string, keyof PageSettingsText['notes']>> = {
  'brain-tools': 'brainTools',
  'agent-runner': 'agentRunner',
  'tool-registry': 'toolRegistry',
};

/** 注册表条目里这里用到的部分（便于单测造数据）。 */
export interface RegistryEntryLike {
  namespace: string;
  fields: ReadonlyArray<{ key: string; uiHint: { tier: 'common' | 'advanced' | 'locked' } }>;
}

/** 本页抽屉实际渲染的配置面（注册表里有的，契约顺序）。 */
export function availableNamespacesOf(feature: SettingsFeature, registry: readonly Pick<RegistryEntryLike, 'namespace'>[]): string[] {
  const present = new Set(registry.map((entry) => entry.namespace));
  return FEATURE_SETTINGS_NAMESPACES[feature].filter((namespace) => present.has(namespace));
}

/** 抽屉里的分组定义（NamespaceGroupPane 的 groups）。 */
export function featureGroupDefs(namespaces: readonly string[], text: PageSettingsText): NamespaceGroupDef[] {
  return namespaces.map((namespace) => {
    const noteKey = NOTE_KEYS[namespace];
    return noteKey !== undefined ? { namespace, note: text.notes[noteKey] } : { namespace };
  });
}

export type FeatureFocusPlacement =
  | { kind: 'pane'; focus: SettingsFocus }
  | { kind: 'advanced'; namespace: string; field: string; tier: 'all' | 'advanced' }
  | { kind: 'group'; namespace: string };

/** 抽屉打开时落到哪（见文件头）；没有落点 / 落点不在本页渲染的组里为 undefined。 */
export function featureFocusPlacement(focus: FeatureSettingsFocus | undefined, namespaces: readonly string[], registry: readonly RegistryEntryLike[]): FeatureFocusPlacement | undefined {
  if (focus === undefined || !namespaces.includes(focus.namespace)) return undefined;
  const { namespace, field } = focus;
  const descriptor = registry.find((entry) => entry.namespace === namespace);
  const placement = field !== undefined ? fieldPlacementOf(descriptor, namespace, field) : undefined;
  if (field !== undefined && placement === 'pane') return { kind: 'pane', focus: { namespace, field } };
  if (field !== undefined && placement === 'advanced') {
    const tier = advancedTierOf(namespace, descriptor?.fields.find((candidate) => candidate.key === field)?.uiHint.tier);
    return { kind: 'advanced', namespace, field, tier };
  }
  return { kind: 'group', namespace };
}

/** 落点要不要把抽屉滚到该组：pane 由行自己滚；第一组本来就在顶上。 */
export function groupToScroll(placement: FeatureFocusPlacement | undefined, namespaces: readonly string[]): string | undefined {
  if (placement === undefined || placement.kind === 'pane') return undefined;
  return placement.namespace === namespaces[0] ? undefined : placement.namespace;
}
