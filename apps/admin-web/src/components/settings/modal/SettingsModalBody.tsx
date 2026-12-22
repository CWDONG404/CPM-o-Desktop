/**
 * 设置主弹窗的内容（lazy，打开时才装载）：左栏 11 组导航 | 中栏「分组头（图标 + 标签）+ 滚动区（分组内容面）」| 右栏解释面板（SettingsHelpPanel）。
 *
 * 深链落点（store 里是未解析的 SettingsQuery，这里用注册表解析）：
 * - 分组：resolveSettingsTarget（page > ns > g，别名映射）；左栏点击 = selectSection；
 * - 字段：fieldPlacementOf → pane（把 focus 交给分组里的行滚动高亮）/ advanced（打开二级「高级设置」弹窗并定位：模型组的面整面 tier=all，
 *   其余常用档字段看整面、高级 / 锁定档只看高级档）；归「能力」页管的隐藏字段改为顶部提示 + 去能力页；
 * - 页内家 namespace（记忆 / 自动化 / 能力 / 画布页的参数，X2）：弹窗壳（usePageHomeRedirect）关弹窗跳功能页；弹窗正开着时收起前的那一帧
 *   顶部同样给「已移到某页」提示（MovedFieldNotice 的页内家口径）；
 * - 锚点（?g=language / setup / advanced）：滚到块的 data-anchor。有专属区块的字段（settingsSections.FIELD_ANCHORS）同样按锚点滚。
 * 每个深链只处理一次（按 serial 记忆），切组时滚动区重挂回到顶部。
 * 解释面板：切组时清掉悬停条目（被重挂的行收不到 mouseleave）；pane 自己 setFallback（契约），pane 没设的由这里补一份「分组标题 + 描述」；卸载时全清。
 * 全局搜索（10-13，search/searchModel.ts）：左栏顶部搜索框，有词时中栏整个换成结果列表（分组头换成「搜索「词」」）；
 * 点结果 / 回车 = openSettings({ns, field})，走上面同一套深链落点，然后清空搜索词回到分组内容。打开弹窗（含 ⌘ , 再按一次）且不是
 * 字段深链时焦点放进搜索框，打开就能直接输入。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { SearchOutlined } from '@ant-design/icons';
import { Spin, type InputRef } from 'antd';
import { useAppInfo } from '../../../desktop/useAppInfo';
import { useConfigRegistry } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import { useAdvancedSettings } from '../../../store/advancedSettings';
import { useSettingsHelp } from '../../../store/settingsHelp';
import { useSettingsModal } from '../../../store/settingsModal';
import { LoadError } from '../../LoadState';
import { MovedFieldNotice } from '../CapabilityNotice';
import { isCapabilityManaged } from '../capabilityHomes';
import { isPageHomedNamespace } from '../pageHomes';
import { AdvancedSettingsHost } from '../compact';
import { ADVANCED_ONLY_NAMESPACES, advancedTierOf, buildSettingsSections, fieldAnchorOf, fieldPlacementOf, parseSettingsQuery, resolveSettingsTarget, type SettingsSection, type SettingsSectionKey } from '../settingsSections';
import { SettingsSearchInput, SettingsSearchResults } from '../search/SettingsSearch';
import { buildSearchIndex, moveActive, searchSettings, type SettingsSearchItem } from '../search/searchModel';
import type { SettingsFocus } from './NamespaceGroupPane';
import { SettingsHelpPanel } from './SettingsHelpPanel';
import { SettingsNav } from './SettingsNav';
import { sectionIcon } from './settingsIcons';
import { AboutPane } from './panes/AboutPane';
import { AppearancePane } from './panes/AppearancePane';
import { ConversationPane } from './panes/ConversationPane';
import { DataPane } from './panes/DataPane';
import { DiagnosticsPane } from './panes/DiagnosticsPane';
import { ModelsPane } from './panes/ModelsPane';
import { PermissionPane } from './panes/PermissionPane';
import { PetPane } from './panes/PetPane';
import { ReadingCompanionPane } from './panes/ReadingCompanionPane';
import { PromptsPane } from './panes/PromptsPane';
import { VoicePane } from './panes/VoicePane';
import type { PaneProps } from './panes/paneProps';

/** 滚动定位：目标可能晚出现（配置面数据未到），短周期重试；命中后闪一下高亮。容器已卸载（isConnected=false）即停。 */
const SCROLL_RETRY_MS = 80;
const SCROLL_RETRY_MAX = 25;
const SCROLL_FLASH_MS = 2400;
const FLASH_CLASS = 'cpm-settings-flash';

function scrollToWithRetry(root: HTMLElement | null, selector: string): () => void {
  let attempts = 0;
  let retryTimer: number | undefined;
  let clearTimer: number | undefined;
  let flashed: HTMLElement | undefined;
  const attempt = (): void => {
    if (root === null || !root.isConnected) return;
    const target = root.querySelector<HTMLElement>(selector);
    if (target === null) {
      if (attempts++ < SCROLL_RETRY_MAX) retryTimer = window.setTimeout(attempt, SCROLL_RETRY_MS);
      return;
    }
    target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    target.classList.add(FLASH_CLASS);
    flashed = target;
    clearTimer = window.setTimeout(() => target.classList.remove(FLASH_CLASS), SCROLL_FLASH_MS);
  };
  attempt();
  return () => {
    window.clearTimeout(retryTimer);
    window.clearTimeout(clearTimer);
    flashed?.classList.remove(FLASH_CLASS);
  };
}

const PANES: Readonly<Record<SettingsSectionKey, (props: PaneProps) => JSX.Element>> = {
  models: ModelsPane,
  voice: VoicePane,
  conversation: ConversationPane,
  prompts: PromptsPane,
  permission: PermissionPane,
  data: DataPane,
  appearance: AppearancePane,
  pet: PetPane,
  browser: ReadingCompanionPane,
  diagnostics: DiagnosticsPane,
  about: AboutPane,
};

function SectionPane(props: PaneProps) {
  const Pane = PANES[props.section.key];
  return <Pane {...props} />;
}

export default function SettingsModalBody() {
  const m = useMessages();
  const request = useSettingsModal((state) => state.target);
  const serial = useSettingsModal((state) => state.serial);
  const selectSection = useSettingsModal((state) => state.selectSection);
  const { data: registry, isLoading, error, refetch } = useConfigRegistry();
  const info = useAppInfo();
  const sections = useMemo(() => buildSettingsSections(registry ?? [], m.settings), [registry, m]);
  const target = useMemo(() => resolveSettingsTarget(request ?? {}, sections), [request, sections]);
  const section: SettingsSection | undefined = target?.section ?? sections[0];
  const namespace = target?.namespace;
  const field = target?.field;
  const descriptor = namespace !== undefined ? registry?.find((candidate) => candidate.namespace === namespace) : undefined;
  const moved = namespace !== undefined && isCapabilityManaged(namespace, field);
  // 页内家 namespace 不归任何分组（resolveSettingsTarget 只给回落分组）：直接看原始请求
  const homedNs = typeof request?.ns === 'string' && isPageHomedNamespace(request.ns) ? request.ns : undefined;
  const homedField = homedNs !== undefined && typeof request?.field === 'string' && request.field !== '' ? request.field : undefined;
  const placement = moved || namespace === undefined ? undefined : fieldPlacementOf(descriptor, namespace, field);
  const focus: SettingsFocus | undefined = placement === 'pane' && namespace !== undefined && field !== undefined ? { namespace, field } : undefined;
  // 有专属区块的字段（o5-adapter.voice → 音色区块）：按锚点滚过去并闪一下
  const anchor = target?.anchor ?? (placement === 'pane' && namespace !== undefined ? fieldAnchorOf(namespace, field) : undefined);
  const bodyRef = useRef<HTMLDivElement>(null);
  const sectionKey = section?.key;
  const sectionLabel = section?.label;
  const sectionDescription = section?.description;

  // 全局搜索：索引随注册表 / 语言重算；有词时中栏换成结果
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const searchRef = useRef<InputRef>(null);
  const searchIndex = useMemo(() => buildSearchIndex(registry ?? [], sections, m.settings, m.shell.nav), [registry, sections, m]);
  const results = useMemo(() => searchSettings(searchIndex, query), [searchIndex, query]);
  const searching = query.trim() !== '';
  const changeQuery = (value: string): void => {
    setQuery(value);
    setActiveIndex(0);
  };
  const pick = (item: SettingsSearchItem): void => {
    changeQuery('');
    useSettingsHelp.getState().clear();
    useSettingsModal.getState().openSettings(parseSettingsQuery(item.href));
  };
  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((current) => moveActive(current, event.key === 'ArrowDown' ? 1 : -1, results.items.length));
    } else if (event.key === 'Enter') {
      const item = results.items[activeIndex];
      if (item !== undefined) {
        event.preventDefault();
        pick(item);
      }
    } else if (event.key === 'Escape' && query !== '') {
      // 有词时 Esc 只清空，不让它冒到弹窗上把设置关掉
      event.preventDefault();
      event.stopPropagation();
      changeQuery('');
    }
  };
  // 打开（含已开着时再按 ⌘ ,）且不是字段深链：焦点进搜索框，打开就能直接输入。只跟 serial（每次 openSettings 自增）走——
  // 左栏换组不抢焦点；字段深链要开二级弹窗定位，也不抢
  useEffect(() => {
    const field = useSettingsModal.getState().target?.field;
    if (field !== undefined && field !== null && field !== '') return;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [serial]);

  // 深链动作（每次 openSettings 只做一次，等注册表到了再判；StrictMode 的二次 effect 不重做）：
  // - 带 field：advanced → 开二级弹窗定位；pane → 行组件自己高亮；
  // - 不带 field 的模型组四个面（落地面上没有通用行，如「更多模型能力 › 配置」/ 旧「查看完整配置面」）→ 直接开整面二级弹窗。
  const handledRef = useRef<number>(0);
  useEffect(() => {
    if (namespace === undefined || registry === undefined || handledRef.current === serial) return;
    handledRef.current = serial;
    if (field === undefined) {
      if (ADVANCED_ONLY_NAMESPACES.includes(namespace)) useAdvancedSettings.getState().open(namespace, { tier: 'all' });
      return;
    }
    if (placement !== 'advanced') return;
    const tier = advancedTierOf(namespace, descriptor?.fields.find((candidate) => candidate.key === field)?.uiHint.tier);
    useAdvancedSettings.getState().open(namespace, { tier, focusField: field });
  }, [serial, namespace, field, placement, descriptor, registry]);

  // 分组内锚点（别名 ?g=language / setup / advanced）：每次打开都滚一次
  useEffect(() => {
    if (anchor === undefined) return;
    return scrollToWithRetry(bodyRef.current, `[data-anchor="${anchor}"]`);
  }, [anchor, sectionKey, serial]);

  // 解释面板：切组时清掉悬停条目；pane 没有 setFallback 的，这里补「分组标题 + 描述」（pane 自己设过的不动——子组件 effect 先于父组件跑）
  useEffect(() => {
    const help = useSettingsHelp.getState();
    help.clear();
    if (sectionLabel !== undefined && help.fallback === null) {
      help.setFallback({ title: sectionLabel, ...(sectionDescription !== undefined && sectionDescription !== '' ? { text: sectionDescription } : {}) });
    }
  }, [sectionKey, sectionLabel, sectionDescription]);
  useEffect(
    () => () => {
      const help = useSettingsHelp.getState();
      help.clear();
      help.setFallback(null);
    },
    [],
  );

  if (section === undefined) return null;
  const version = info.data?.version;
  return (
    <>
      <SettingsNav
        sections={sections}
        activeKey={section.key}
        searching={searching}
        onSelect={(key) => {
          changeQuery('');
          selectSection(key);
        }}
        search={<SettingsSearchInput value={query} {...(searching && results.items.length > 0 ? { activeIndex } : {})} onChange={changeQuery} onKeyDown={onSearchKeyDown} inputRef={searchRef} />}
        {...(version !== undefined ? { version } : {})}
      />
      <div className="cpm-settings-modal-main" ref={bodyRef}>
        {searching ? (
          <header className="cpm-settings-modal-head" data-section="search">
            <span className="cpm-settings-modal-head-icon" aria-hidden>
              <SearchOutlined />
            </span>
            <h2 className="cpm-settings-modal-head-title" title={m.settings.search.title(query.trim())}>
              {m.settings.search.title(query.trim())}
            </h2>
          </header>
        ) : (
          <header className="cpm-settings-modal-head" data-section={section.key}>
            <span className="cpm-settings-modal-head-icon" aria-hidden>{sectionIcon(section.key)}</span>
            <h2 className="cpm-settings-modal-head-title" title={section.label}>
              {section.label}
            </h2>
          </header>
        )}
        {/* key 绑分组：切组重挂滚动区，回到顶部；搜索结果单独一个滚动区 */}
        <div className="cpm-settings-modal-scroll" key={searching ? 'search' : section.key}>
          <div className="cpm-settings-modal-pane" data-section={searching ? 'search' : section.key}>
            {searching ? (
              <SettingsSearchResults query={query.trim()} items={results.items} total={results.total} activeIndex={activeIndex} onPick={pick} onHover={setActiveIndex} />
            ) : isLoading && registry === undefined ? (
              <Spin style={{ display: 'block', margin: '48px auto' }} />
            ) : error ? (
              <LoadError title={m.settings.page.registry} error={error} onRetry={() => void refetch()} />
            ) : (
              <>
                {moved && namespace !== undefined && field !== undefined && <MovedFieldNotice namespace={namespace} field={field} />}
                {homedNs !== undefined && <MovedFieldNotice namespace={homedNs} {...(homedField !== undefined ? { field: homedField } : {})} />}
                <SectionPane section={section} sections={sections} {...(focus !== undefined ? { focus } : {})} {...(anchor !== undefined ? { anchor } : {})} />
              </>
            )}
          </div>
        </div>
      </div>
      <SettingsHelpPanel />
      <AdvancedSettingsHost />
    </>
  );
}
