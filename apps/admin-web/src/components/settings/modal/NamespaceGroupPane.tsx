/**
 * 通用分组内容：若干配置 namespace → 每个一组 = 标题行（一条 SettingRow：短名 / 注册表 label 在前，右侧「测试连接」+「高级设置（N）›」；
 * 注册表的一句说明与附注不再写在行里，悬停 / 聚焦标题行时发布到右侧解释面板）+ 可选的前置行（lead，自绘的行如权限档位 / 桌宠角色）
 * + 该面常用档的紧凑行（CompactNamespaceRows，名称在前 · 控件在后 · 改完即存）+ 可选的页脚行（tail）。
 * 组与组之间 18px 间距 + 细分隔线（settings-modal.css）；描述符加载中用 Skeleton；深链 focus 命中的组把 field 透传给行组件滚动高亮。
 * 行里不出的字段（lead 自己承载的 / 归能力页管的工具开关）由 exclude 与 promptFields.rowHiddenFieldsOf（能力页 + 系统提示词组接管的字段）排除，二级弹窗的计数同口径。
 * 常用档但只在二级弹窗出的字段（settingsSections.ADVANCED_ONLY_FIELDS，如权限的高风险工具前缀）：主行不出，二级弹窗改看整面并扣掉主行已有的字段。
 */
import { useState, type ReactNode } from 'react';
import { Alert, Button, Skeleton, Tag } from 'antd';
import { useConfig, useConfigCheck } from '../../../hooks/useConfig';
import { useMessages } from '../../../i18n/messages';
import type { ConfigCheckResult } from '../../../types/api';
import { AdvancedSettingsLink, CompactNamespaceRows, SettingRow } from '../compact';
import { ADVANCED_ONLY_FIELDS, namespaceShortLabel } from '../settingsSections';

export interface NamespaceGroupDef {
  namespace: string;
  /** 不在行里出的字段（lead 自己承载的 / 别处已露出的）；二级弹窗同样排除。 */
  exclude?: readonly string[];
  enumLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 覆盖标题（缺省 = 文案包短名，没有短名用注册表 label）。 */
  title?: string;
  /** 覆盖一句说明（缺省 = 注册表 description）；进解释面板，不在行里显示。 */
  description?: string;
  /** 附注（如「子智能体档位在能力页管理」）；并进解释面板正文。 */
  note?: string;
  /** 紧凑行之前插入的内容（自绘的行）。 */
  lead?: ReactNode;
  /** 紧凑行之后插入的内容（页脚动作行）。 */
  tail?: ReactNode;
  /** 常用档一个通用行都没有时不出「没有匹配的设置项」（lead 自绘了全部常用控件的组，如浏览器伴读）。 */
  hideEmptyRows?: boolean;
}

/** 深链定位：某 namespace 的某字段。 */
export interface SettingsFocus {
  namespace: string;
  field: string;
}

export interface NamespaceGroupPaneProps {
  groups: readonly NamespaceGroupDef[];
  focus?: SettingsFocus;
}

/** 标题行悬停时发布的说明正文：注册表描述 + 附注（空的跳过；都没有为空串 → 面板显示「该模块没有整体说明」）。 */
export function groupHelpText(description: string | undefined, note: string | undefined): string {
  return [description, note].filter((part): part is string => part !== undefined && part !== '').join('\n\n');
}

type CheckOutcome = ConfigCheckResult | { error: string };

function CheckButton({ namespace }: { namespace: string }) {
  const m = useMessages();
  const check = useConfigCheck(namespace);
  const [outcome, setOutcome] = useState<CheckOutcome>();
  const text = outcome === undefined ? undefined : 'error' in outcome ? `${m.settings.namespacePanel.checkFailed}：${outcome.error}` : outcome.ok ? m.settings.namespacePanel.connected(outcome.latencyMs) : `${m.settings.namespacePanel.notConnected}：${outcome.detail}`;
  const ok = outcome !== undefined && !('error' in outcome) && outcome.ok;
  return (
    <>
      {text !== undefined && (
        <Tag className="cpm-settings-group-check" data-ok={ok ? '1' : '0'} color={ok ? 'green' : 'orange'} style={{ margin: 0, maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }} title={text}>
          {text}
        </Tag>
      )}
      <Button
        size="small"
        type="text"
        loading={check.isPending}
        className="cpm-settings-group-check-btn"
        onClick={() =>
          check.mutate(undefined, {
            onSuccess: (result) => setOutcome(result),
            onError: (failure) => setOutcome({ error: failure instanceof Error ? failure.message : String(failure) }),
          })
        }
      >
        {m.common.testConnection}
      </Button>
    </>
  );
}

export function NamespaceGroup({ def, focusField }: { def: NamespaceGroupDef; focusField?: string }) {
  const m = useMessages();
  const { data, isLoading, error } = useConfig(def.namespace);
  if (isLoading && data === undefined) {
    return (
      <section className="cpm-settings-group cpm-settings-group-loading" data-namespace={def.namespace}>
        <Skeleton active title={{ width: 160 }} paragraph={{ rows: 2 }} />
      </section>
    );
  }
  if (error || data === undefined) {
    return (
      <section className="cpm-settings-group" data-namespace={def.namespace}>
        <Alert type="error" showIcon message={m.settings.namespacePanel.loadFailed(def.namespace)} description={error !== null && error !== undefined ? String(error) : undefined} />
      </section>
    );
  }
  const title = def.title ?? namespaceShortLabel(m.settings, def.namespace) ?? data.label;
  const description = def.description ?? data.description;
  // 只在二级弹窗出的常用档字段：主行扣掉它们；「高级设置（N）」改为整面（tier=all）扣掉主行已露出的常用字段 → 高级档 + 这些字段
  const demoted = ADVANCED_ONLY_FIELDS[def.namespace] ?? [];
  const exclude = demoted.length > 0 ? [...(def.exclude ?? []), ...demoted] : def.exclude;
  const shownCommon = data.fields.filter((field) => field.uiHint.tier === 'common' && !demoted.includes(field.key)).map((field) => field.key);
  const advanced = demoted.length > 0 ? { tier: 'all' as const, exclude: [...(def.exclude ?? []), ...shownCommon] } : def.exclude !== undefined ? { exclude: def.exclude } : {};
  return (
    <section className="cpm-settings-group" data-namespace={def.namespace}>
      <SettingRow
        className="cpm-settings-group-head"
        data-key={`group:${def.namespace}`}
        label={title}
        helpTitle={title}
        help={groupHelpText(description, def.note)}
        control={
          <>
            {data.checkable === true && <CheckButton namespace={def.namespace} />}
            <AdvancedSettingsLink namespace={def.namespace} {...advanced} />
          </>
        }
      />
      {def.lead}
      <CompactNamespaceRows namespace={def.namespace} tier="common" {...(def.hideEmptyRows === true ? { hideEmpty: true } : {})} {...(exclude !== undefined ? { exclude } : {})} {...(def.enumLabels !== undefined ? { enumLabels: def.enumLabels } : {})} {...(focusField !== undefined ? { focusField } : {})} />
      {def.tail}
    </section>
  );
}

export function NamespaceGroupPane({ groups, focus }: NamespaceGroupPaneProps) {
  return (
    <div className="cpm-settings-groups">
      {groups.map((def) => (
        <NamespaceGroup key={def.namespace} def={def} {...(focus !== undefined && focus.namespace === def.namespace ? { focusField: focus.field } : {})} />
      ))}
    </div>
  );
}
