/**
 * 设置全局搜索的两块视图（纯 props，单测静态渲染；状态与跳转在 SettingsModalBody）：
 *
 *   左栏顶部：[🔍 搜索设置        ]                 ← SettingsSearchInput（⌘ , 打开设置后焦点就在这里，直接输入即搜）
 *   中栏（有搜索词时整个替换分组内容）：
 *     搜索「tls」 · 3 项                ↑↓ 选择 · 回车跳转 · Esc 清空
 *     跳过 TLS 证书校验                                    [高级设置]
 *     模型与端点 › 前台语音模型 · o5-adapter.tlsInsecureSkipVerify
 *     自签/内网 CA 的 wss 端点打开（连通检测与会话连接同时生效）。
 *
 * - 键盘（输入框上）：↑↓ 移动选中、回车跳到选中项、Esc 有词时清空（不关弹窗）、没词时照常关弹窗；
 * - 结果行悬停 = 选中 + 把完整说明发布到右侧解释面板（与设置行同一个 store）；点 = 跳转（走 /settings?ns=&field= 深链；
 *   页内家字段标「在「记忆」页」，点了由设置弹窗壳关弹窗跳功能页的设置抽屉；分组条目标「分组」、不出键名路径，点了打开该分组 /settings?g=）；
 * - 列表 role=listbox、行 role=option + aria-selected，输入框 aria-activedescendant 指向选中行。
 */
import { useEffect, useRef, type KeyboardEvent, type Ref } from 'react';
import { SearchOutlined } from '@ant-design/icons';
import { Input, Tag, type InputRef } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { useSettingsHelp } from '../../../store/settingsHelp';
import { firstSentence, type SettingsSearchItem } from './searchModel';

/** 结果列表的 DOM id（输入框 aria-controls）；行 id = `${SEARCH_LIST_ID}-<序号>`。 */
export const SEARCH_LIST_ID = 'cpm-settings-search-results';

export interface SettingsSearchInputProps {
  value: string;
  /** 选中行的序号（aria-activedescendant；没有结果时不给）。 */
  activeIndex?: number;
  onChange: (value: string) => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  inputRef?: Ref<InputRef>;
}

export function SettingsSearchInput({ value, activeIndex, onChange, onKeyDown, inputRef }: SettingsSearchInputProps) {
  const t = useMessages().settings.search;
  return (
    <div className="cpm-settings-search" role="search">
      <Input
        ref={inputRef}
        size="small"
        allowClear
        className="cpm-settings-search-input"
        prefix={<SearchOutlined style={{ fontSize: 12, opacity: 0.6 }} />}
        placeholder={t.placeholder}
        title={t.label}
        aria-label={t.label}
        role="combobox"
        aria-expanded={value.trim() !== ''}
        aria-controls={SEARCH_LIST_ID}
        {...(activeIndex !== undefined ? { 'aria-activedescendant': `${SEARCH_LIST_ID}-${activeIndex}` } : {})}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={onKeyDown}
      />
    </div>
  );
}

export interface SettingsSearchResultsProps {
  query: string;
  items: readonly SettingsSearchItem[];
  total: number;
  activeIndex: number;
  onPick: (item: SettingsSearchItem) => void;
  onHover: (index: number) => void;
}

export function SettingsSearchResults({ query, items, total, activeIndex, onPick, onHover }: SettingsSearchResultsProps) {
  const m = useMessages();
  const t = m.settings.search;
  const publish = useSettingsHelp((state) => state.publish);
  const listRef = useRef<HTMLDivElement>(null);
  // ↑↓ 移动时把选中行带进视口（只在列表里滚，不动外层）
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`#${SEARCH_LIST_ID}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, items]);
  const where = (item: SettingsSearchItem): string | undefined =>
    item.where === 'advanced'
      ? t.where.advanced
      : item.where === 'capabilities'
        ? t.where.capabilities
        : item.where === 'page'
          ? t.where.page(item.sectionLabel)
          : item.where === 'section'
            ? t.where.section
            : undefined;
  return (
    <div className="cpm-settings-search-results" data-query={query}>
      <div className="cpm-settings-search-summary">
        <span className="cpm-settings-search-count">{items.length > 0 ? t.count(total) : ''}</span>
        <span className="cpm-settings-search-keys">{t.keys}</span>
      </div>
      {items.length === 0 ? (
        <div className="cpm-settings-search-empty" role="status">
          {t.empty}
        </div>
      ) : (
        <div className="cpm-settings-search-list" id={SEARCH_LIST_ID} role="listbox" aria-label={t.title(query)} ref={listRef}>
          {items.map((item, index) => {
            const active = index === activeIndex;
            const tag = where(item);
            const isSection = item.where === 'section';
            return (
              <div
                key={isSection ? `section:${item.sectionKey ?? item.label}` : `${item.namespace}.${item.key}`}
                id={`${SEARCH_LIST_ID}-${index}`}
                role="option"
                aria-selected={active}
                tabIndex={-1}
                className={`cpm-settings-search-item${active ? ' cpm-settings-search-item-active' : ''}`}
                {...(isSection ? { 'data-search-section': item.sectionKey } : { 'data-namespace': item.namespace, 'data-field': item.key })}
                data-where={item.where}
                onMouseEnter={() => {
                  onHover(index);
                  publish({ title: item.label, ...(item.help !== '' ? { text: item.help } : {}), ...(isSection ? {} : { meta: [{ label: m.settings.compact.meta.key, value: `${item.namespace}.${item.key}` }] }) });
                }}
                // 按下就跳（不等 click）：输入框不会先失焦把结果列表收起
                onMouseDown={(event) => {
                  event.preventDefault();
                  onPick(item);
                }}
              >
                <div className="cpm-settings-search-item-head">
                  <span className="cpm-settings-search-item-label">{item.label}</span>
                  {tag !== undefined && (
                    <Tag className="cpm-settings-search-item-where" style={{ margin: 0, fontSize: 11, lineHeight: '18px' }}>
                      {tag}
                    </Tag>
                  )}
                </div>
                {!isSection && (
                  <div className="cpm-settings-search-item-path">
                    {/* 分区名与分组名相同（专属分组的字段，如「音色」）时只写一次 */}
                    {item.paneLabel === item.sectionLabel ? item.sectionLabel : `${item.sectionLabel} › ${item.paneLabel}`} · <code>{`${item.namespace}.${item.key}`}</code>
                  </div>
                )}
                {item.help !== '' && <div className="cpm-settings-search-item-help">{firstSentence(item.help)}</div>}
              </div>
            );
          })}
          {total > items.length && <div className="cpm-settings-search-more">{t.more(items.length, total)}</div>}
        </div>
      )}
    </div>
  );
}
