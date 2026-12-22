/**
 * 设置全局搜索的纯函数层（无 React；SettingsModalBody / SettingsSearch 与单测共用）。
 *
 * 起因（10-13 用户：「也没看到页面哪里能配置『跳过 TLS 证书校验』，现在好多设置都找不到了」；端点级设置的设计说明 §5）：
 * 0.2.13 设置弹窗把模型组四个面的字段都收进了二级「高级设置」，常用面以外的字段也只在弹窗里，按名字找不到。
 *
 * - 数据源 = 配置注册表（useConfigRegistry：已按当前语言套好覆盖层的 label / help）+ settingsSections 的分组归属：
 *   每个可见分组认领的每个配置面的每个字段一条（visibleWhen 当前不显示的字段不收——跳过去也看不到）；
 * - 匹配：按空白切词，每个词都要命中「字段名 / 键名（含 `命名空间.键`）/ 分组名 / 分区名 / 说明」之一（不区分大小写）；
 *   打分：整串等于键名或 `命名空间.键` 最高，其次字段名开头 / 包含、键名包含、分组分区、说明；同分按分组顺序与注册表顺序；
 * - 落点 = 现有深链契约 /settings?ns=<命名空间>&field=<键>（settingsSearchHref）：fieldPlacementOf 决定落到分组行高亮（pane）还是
 *   二级「高级设置」定位（advanced）；归能力页管的字段（capabilityHomes）照样能搜到，点了走 MovedFieldNotice；
 *   归「系统提示词」组的字段（promptFields：interaction 的提示词 / 自定义语种、brain.systemPrompt）分组名记成系统提示词组（深链也落那里）；
 *   有专属分组的字段（fieldHomes：o5-adapter.voice → 「音色」组）分组名 / 分区名记成那个分组，另带分组的搜索关键词
 *   （settings.sections.<key>.keywords，如「声音 嗓音 voice」：搜这些词也命中）；
 * - 页内家（10-16，pageHomes.ts：记忆 / 自动化 / 能力 / 画布页「设置」抽屉里的配置面）不在任何分组里，单独收：分组名记成功能页名（侧栏入口名），
 *   落点 where='page'（结果行标「在「记忆」页」）；深链照旧 /settings?ns=&field=，由设置弹窗壳统一改去功能页（usePageHomeRedirect）。
 * - 分组条目（12-04，settingsSections 里标了 searchEntry 的分组，目前是「浏览器伴读」）：分组本身一条，where='section'，按分组名与 keywords 匹配
 *   （与字段名同档计分；索引里排在所有字段前面，同分时先出分组），落点 /settings?g=<分组>；分组里的字段条目也带上该分组的 keywords。
 */
import { isFieldVisible } from '../../ConfigForm';
import { isCapabilityManaged } from '../capabilityHomes';
import { isPromptField } from '../promptFields';
import { currentValuesOf } from '../compact/compactModel';
import { PAGE_SETTINGS_HOMES } from '../pageHomes';
import { FEATURE_NAV_KEYS } from '../pageHomeTarget';
import { fieldHomeOf } from '../fieldHomes';
import { fieldPlacementOf, namespaceShortLabel, settingsSectionHref, type SettingsSection, type SettingsSectionKey, type SettingsText } from '../settingsSections';
import type { Messages } from '../../../i18n/messages/zh-CN';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../../../types/api';

/** 结果点下去落在哪：分组里的行高亮 / 二级「高级设置」/ 能力页（字段已挪走，设置里只给提示）/ 功能页的「设置」抽屉（页内家）/ 整个分组（分组条目）。 */
export type SearchWhere = 'pane' | 'advanced' | 'capabilities' | 'page' | 'section';

export interface SettingsSearchItem {
  /** 配置面（分组条目为空串）。 */
  namespace: string;
  /** 字段键（分组条目为空串）。 */
  key: string;
  /** 字段名（当前语言）。 */
  label: string;
  /** 字段说明（当前语言；没有 → 空串）。 */
  help: string;
  /** 所在分组；页内家字段不在任何分组里 → 不给（看 where='page' 与 sectionLabel）。 */
  sectionKey?: SettingsSectionKey;
  /** 分组名（左栏那一项）；页内家字段 = 功能页名（侧栏入口名，如「记忆」）。 */
  sectionLabel: string;
  /** 分区名（模型组：前台语音模型 / 后台任务模型；其余：配置面短名或注册表标签）。 */
  paneLabel: string;
  tier: ConfigFieldDescriptor['uiHint']['tier'];
  where: SearchWhere;
  /** 现有深链：/settings?ns=<命名空间>&field=<键>。 */
  href: string;
  /** 额外的搜索关键词（专属分组的 keywords；按分组 / 分区同档计分）。 */
  keywords?: string;
}

export interface SettingsSearchResult {
  items: SettingsSearchItem[];
  /** 命中总数（items 只截前 limit 条）。 */
  total: number;
}

/** 结果最多列多少条（再多就让人多打几个字）。 */
export const SEARCH_RESULT_LIMIT = 50;
/** 结果行里说明截到多长。 */
export const SEARCH_HELP_MAX = 90;

/** 字段深链（同 /settings?ns=&field= 契约；SettingsDeepLink / openSettings 都认）。 */
export function settingsSearchHref(namespace: string, key: string): string {
  return `/settings?${new URLSearchParams({ ns: namespace, field: key }).toString()}`;
}

/** 说明的第一句（到第一个句号 / 换行为止，过长截断加省略号；没有说明 → 空串）。 */
export function firstSentence(help: string | undefined, max = SEARCH_HELP_MAX): string {
  const text = (help ?? '').trim();
  if (text === '') return '';
  const line = text.split('\n')[0]!;
  const stop = line.search(/[。！？]|\.\s|\.$/);
  const sentence = stop >= 0 ? line.slice(0, stop + 1) : line;
  return sentence.length > max ? `${sentence.slice(0, max - 1)}…` : sentence;
}

/** 分区名：模型组两个面用「前台语音模型 / 后台任务模型」（与「模型与端点」里的分区标题一致），其余用配置面短名，再没有用注册表标签。 */
export function paneLabelOf(text: SettingsText, descriptor: Pick<ConfigNamespaceDescriptor, 'namespace' | 'label'>): string {
  if (descriptor.namespace === 'o5-adapter') return text.modelsPanel.voice.title;
  if (descriptor.namespace === 'brain') return text.modelsPanel.brain.title;
  return namespaceShortLabel(text, descriptor.namespace) ?? descriptor.label;
}

/**
 * 注册表 + 分组 → 搜索条目（分组条目在最前；字段按分组顺序、分组内按认领顺序、配置面内按注册表字段顺序；页内家的面排在最后，按 pageHomes 顺序）。
 * 没被任何分组展示、也不是页内家的面不收；visibleWhen 当前不显示的字段不收；nav（侧栏入口名 shell.nav）不给时页内家的面不收。
 */
export function buildSearchIndex(
  registry: readonly ConfigNamespaceDescriptor[],
  sections: readonly SettingsSection[],
  text: SettingsText,
  nav?: Messages['shell']['nav'],
): SettingsSearchItem[] {
  const out: SettingsSearchItem[] = [];
  const prompts = sections.find((candidate) => candidate.key === 'prompts');
  // 分组条目排最前：同分时功能分组先于零散字段（如搜「伴读」：先是「浏览器伴读」分组，再是各处的伴读字段）
  // 插件没装上（分组没认领到任何配置面）时不出：点进去也只有「服务端没有加载」
  for (const section of sections) if (section.searchEntry === true && section.available.length > 0) out.push(sectionItem(text, section));
  for (const section of sections) {
    for (const namespace of section.available) {
      const descriptor = registry.find((candidate) => candidate.namespace === namespace);
      if (descriptor === undefined) continue;
      const values = currentValuesOf(descriptor.fields);
      const paneLabel = paneLabelOf(text, descriptor);
      for (const field of descriptor.fields) {
        if (!isFieldVisible(field, values)) continue;
        const where: SearchWhere = isCapabilityManaged(namespace, field.key) ? 'capabilities' : (fieldPlacementOf(descriptor, namespace, field.key) ?? 'advanced');
        const fieldHome = fieldHomeOf(namespace, field.key);
        const homed = fieldHome !== undefined ? sections.find((candidate) => candidate.key === fieldHome.section) : undefined;
        const home = homed ?? (prompts !== undefined && isPromptField(namespace, field.key) ? prompts : section);
        const keywords = sectionKeywordsOf(text, home.key);
        out.push({
          namespace,
          key: field.key,
          label: field.uiHint.label,
          help: field.uiHint.help ?? '',
          sectionKey: home.key,
          sectionLabel: home.label,
          paneLabel: homed !== undefined ? homed.label : paneLabel,
          tier: field.uiHint.tier,
          where,
          href: settingsSearchHref(namespace, field.key),
          ...(keywords !== undefined ? { keywords } : {}),
        });
      }
    }
  }
  if (nav !== undefined) out.push(...pageHomedItems(registry, text, nav));
  return out;
}

/** 分组条目（searchEntry 的分组）：名字 = 分组名，说明 = 分组描述，落点 = 打开该分组。 */
function sectionItem(text: SettingsText, section: SettingsSection): SettingsSearchItem {
  const keywords = sectionKeywordsOf(text, section.key);
  return {
    namespace: '',
    key: '',
    label: section.label,
    help: section.description,
    sectionKey: section.key,
    sectionLabel: section.label,
    paneLabel: section.label,
    tier: 'common',
    where: 'section',
    href: settingsSectionHref(section.key),
    ...(keywords !== undefined ? { keywords } : {}),
  };
}

/** 页内家配置面的条目：分组名 = 功能页名；落点 page（能力页管的工具开关仍记 capabilities，点了落工具行）。 */
function pageHomedItems(registry: readonly ConfigNamespaceDescriptor[], text: SettingsText, nav: Messages['shell']['nav']): SettingsSearchItem[] {
  const out: SettingsSearchItem[] = [];
  for (const [namespace, home] of Object.entries(PAGE_SETTINGS_HOMES)) {
    const descriptor = registry.find((candidate) => candidate.namespace === namespace);
    if (descriptor === undefined) continue;
    const values = currentValuesOf(descriptor.fields);
    const paneLabel = paneLabelOf(text, descriptor);
    for (const field of descriptor.fields) {
      if (!isFieldVisible(field, values)) continue;
      out.push({
        namespace,
        key: field.key,
        label: field.uiHint.label,
        help: field.uiHint.help ?? '',
        sectionLabel: nav[FEATURE_NAV_KEYS[home.feature]],
        paneLabel,
        tier: field.uiHint.tier,
        where: isCapabilityManaged(namespace, field.key) ? 'capabilities' : 'page',
        href: settingsSearchHref(namespace, field.key),
      });
    }
  }
  return out;
}

/** 分组的搜索关键词（文案包 settings.sections.<key>.keywords；没有 → undefined）。 */
function sectionKeywordsOf(text: SettingsText, key: SettingsSectionKey): string | undefined {
  const entry = (text.sections as Record<string, { keywords?: string } | undefined>)[key];
  return entry?.keywords !== undefined && entry.keywords !== '' ? entry.keywords : undefined;
}

/** 搜索词 → 小写词表（按空白切，去空）。 */
export function searchTokens(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token !== '');
}

const SCORE = { exactKey: 1000, labelPrefix: 120, label: 80, key: 60, pane: 25, help: 10 } as const;

/** 单个词在一条里的得分（0 = 没命中）。 */
function tokenScore(item: SettingsSearchItem, token: string): number {
  const label = item.label.toLowerCase();
  if (label.startsWith(token)) return SCORE.labelPrefix;
  if (label.includes(token)) return SCORE.label;
  // 分组条目：分组名之外只认 keywords（与字段名同档：搜功能名时分组排在零散字段前面）
  if (item.where === 'section') return item.keywords !== undefined && item.keywords.toLowerCase().includes(token) ? SCORE.label : 0;
  const key = item.key.toLowerCase();
  const id = `${item.namespace}.${item.key}`.toLowerCase();
  if (key.includes(token) || id.includes(token)) return SCORE.key;
  if (item.paneLabel.toLowerCase().includes(token) || item.sectionLabel.toLowerCase().includes(token)) return SCORE.pane;
  if (item.keywords !== undefined && item.keywords.toLowerCase().includes(token)) return SCORE.pane;
  if (item.help.toLowerCase().includes(token)) return SCORE.help;
  return 0;
}

/**
 * 搜索：空白查询 → 空结果；每个词都要命中（AND），按得分降序、同分保持索引顺序（分组顺序 → 注册表顺序）；
 * 整串等于键名或 `命名空间.键`（如 `o5-adapter.tlsInsecureSkipVerify`）排最前。items 截前 limit 条，total 是命中总数。
 */
export function searchSettings(index: readonly SettingsSearchItem[], query: string, limit = SEARCH_RESULT_LIMIT): SettingsSearchResult {
  const tokens = searchTokens(query);
  if (tokens.length === 0) return { items: [], total: 0 };
  const whole = query.trim().toLowerCase();
  const scored: Array<{ item: SettingsSearchItem; score: number; order: number }> = [];
  index.forEach((item, order) => {
    let score = 0;
    for (const token of tokens) {
      const hit = tokenScore(item, token);
      if (hit === 0) return;
      score += hit;
    }
    if (item.where !== 'section' && (whole === item.key.toLowerCase() || whole === `${item.namespace}.${item.key}`.toLowerCase())) score += SCORE.exactKey;
    scored.push({ item, score, order });
  });
  scored.sort((left, right) => right.score - left.score || left.order - right.order);
  return { items: scored.slice(0, limit).map((entry) => entry.item), total: scored.length };
}

/** ↑↓ 移动选中项（到头不绕回；没有结果 → 0）。 */
export function moveActive(index: number, delta: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(count - 1, Math.max(0, index + delta));
}
