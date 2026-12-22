/**
 * 配置字段行 = SettingRow 的配置面形态（用户反馈 10-10：「名称放前面，开关和选项展示放后面」「解释太长，利用右侧解释面板」）：
 *
 *   [名称][锁 / 配置文件 / ✓已保存 / 错误 / 清除密钥] ……… [控件]
 *
 * - 说明不在行内：悬停 / 聚焦时由 SettingRow 发布到右侧解释面板——正文 = uiHint.help（锁定项附锁定原因、配置文件项附文件提示），
 *   meta = 键 / 默认值 / 来源（配置文件 · 设置页 · 默认）/ 档位（常用 · 高级 · 锁定）；
 * - 改完即存（没有表单级保存按钮）：
 *   boolean / enum：改完立即 PUT（只带该键），开关先切后存（乐观），失败回退并 message.error；
 *   number / string / string[]：失焦或回车、且值真的变了才存（shouldSaveOnBlur 纯函数判定）；
 *   secret：输入非空后失焦 / 回车才存，没输入绝不提交；已设置时名称旁给「清除」（Popconfirm，提交空串 = 回退环境变量）；
 *   json：「编辑 JSON」小按钮 → JsonValueEditor；string 超过 80 字或含换行（系统提示词一类）同理走「编辑文本」弹窗；
 *   成功：名称旁闪「✓ 已保存」1.5s，hooks 已失效配置缓存 → 服务端值回来后草稿 / 乐观值自动让位；请求未返回前本行控件禁用。
 * - 提示词行（设置 › 系统提示词）：multiline 恒走「编辑文本」弹窗（空值也是）；restorable 在值≠默认时名称旁给「恢复默认」（Popconfirm 后写回默认值）；
 *   extraMeta 追加名称旁的小标记（如「各语种共用」）。
 * - 只读（锁定项 / 配置文件提供）：开关 / 下拉禁用显示当前值，其余用只读文本（secret 只显示脱敏），名称旁锁图标 + Tooltip 说原因。
 * - 行的定位属性是 data-key=字段键（focusField 高亮用）；kind / 档位 / 来源以类名形式带在行上（cpm-cfg-kind-* / -tier-* / -source-*）。
 * - 插件级「启用」开关（enabledSwitch.ts）：通用标签换成「启用 + 组名」（groupName）；危险开关 / 授权确认往「关」拨时先弹确认框（ConfirmOffSwitch）。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CheckOutlined, LockOutlined } from '@ant-design/icons';
import { Button, Input, InputNumber, Popconfirm, Select, Switch, Tooltip, message } from 'antd';
import { useConfigMutation } from '../../../hooks/useConfig';
import { useMessages, type Messages } from '../../../i18n/messages';
import type { ConfigFieldDescriptor } from '../../../types/api';
import { fileProvidedHint } from '../../ConfigForm';
import type { FieldInputHint } from '../models/voiceProviders';
import { ConfirmOffSwitch } from './ConfirmOffSwitch';
import { enabledSwitchOf } from './enabledSwitch';
import { JsonValueEditor } from './JsonValueEditor';
import { SettingRow } from './SettingRow';
import { SAVED_FLASH_MS, isLongText, nextValueOf, readSecret, readonlyTextOf, shouldSaveOnBlur, type CompactControlKind, type CompactRow } from './compactModel';
import './compact.css';

/** 各控件宽度（px）：Select 180 / InputNumber 120 / Input · Password · tags 280；Switch 自适应；json 与长文本是按钮。 */
export const CONTROL_WIDTH: Readonly<Record<Exclude<CompactControlKind, 'switch' | 'json'>, number>> = {
  select: 180,
  number: 120,
  text: 280,
  secret: 280,
  tags: 280,
};

/** 解释面板 meta 里「默认值」一格的最大长度（JSON / 长字符串截断）。 */
const DEFAULT_VALUE_MAX = 80;

type CompactText = Messages['settings']['compact'];
type CommonText = Messages['common'];

/** 默认值的显示形态：secret 不显示；布尔给已启用 / 已停用；空串给「（空）」；结构化值给单行 JSON（截断）。 */
export function defaultValueText(field: Pick<ConfigFieldDescriptor, 'kind' | 'defaultValue'>, text: { on: string; off: string; none: string; unset: string }): string {
  if (field.kind === 'secret') return text.unset;
  const value = field.defaultValue;
  if (value === undefined || value === null) return text.none;
  if (typeof value === 'boolean') return value ? text.on : text.off;
  if (typeof value === 'string') return value === '' ? text.none : value.length > DEFAULT_VALUE_MAX ? `${value.slice(0, DEFAULT_VALUE_MAX)}…` : value;
  const json = JSON.stringify(value) ?? '';
  return json.length > DEFAULT_VALUE_MAX ? `${json.slice(0, DEFAULT_VALUE_MAX)}…` : json;
}

/** 解释面板的 meta 列表：键 / 默认值 / 来源 / 档位（与设计规范一致；单测直接调用）。 */
export function fieldHelpMeta(namespace: string, field: ConfigFieldDescriptor, t: CompactText, common: CommonText): Array<{ label: string; value: string }> {
  const source = field.source === 'file' ? `${t.source.file}${field.sourceFile !== undefined ? ` · ${field.sourceFile}` : ''}` : field.source === 'db' ? t.source.db : t.source.default;
  return [
    { label: t.meta.key, value: `${namespace}.${field.key}` },
    { label: t.meta.defaultValue, value: defaultValueText(field, { on: common.enabled, off: common.disabled, none: common.none, unset: t.unset }) },
    { label: t.meta.source, value: source },
    { label: t.meta.tier, value: t.tier[field.uiHint.tier] },
  ];
}

/**
 * 解释面板正文：[按当前值联动的首行] + 一句话说明 + 锁定原因 + 配置文件提示（按行拼；都没有时空串 → 面板显示「此项没有更多说明」）。
 * lead = 协议联动提示（如 semantic-v4 下音频键「填本机 WAV 或 builtin:」），放最前面。
 */
export function fieldHelpText(row: Pick<CompactRow, 'field' | 'locked' | 'fromFile'>, lockReasonLine: (reason: string) => string, lead?: string): string {
  const parts: string[] = [];
  if (lead !== undefined && lead !== '') parts.push(lead);
  const help = row.field.uiHint.help;
  if (help !== undefined && help !== '') parts.push(help);
  if (row.locked && row.field.uiHint.lockReason !== undefined && row.field.uiHint.lockReason !== '') parts.push(lockReasonLine(row.field.uiHint.lockReason));
  if (row.fromFile) parts.push(fileProvidedHint(row.field));
  return parts.join('\n');
}

export interface CompactFieldRowProps {
  namespace: string;
  row: CompactRow;
  /** 枚举选项显示名（字段名 → 取值 → 当前语言的名字）；没给的显示取值本身。 */
  enumLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  dense?: boolean;
  /** focusField 命中：加高亮类（由 CompactNamespaceRows 定时清掉）。 */
  focused?: boolean;
  /** 按配置面现值联动的输入提示（单行文本框的占位 + 解释面板首行；如 semantic-v4 下的音频键）；没有就照旧。 */
  inputHint?: FieldInputHint;
  /** 文本字段恒走多行「编辑文本」弹窗（提示词一类：空值也不出单行框）。 */
  multiline?: boolean;
  /** 值≠默认值时名称旁给「恢复默认」（确认后写回默认值；只读行不出）。 */
  restorable?: boolean;
  /** 名称旁追加的小标记。 */
  extraMeta?: ReactNode;
  /** 所在分组名（光秃秃的「启用」开关据此改名为「启用 + 组名」，见 enabledSwitch.ts）。 */
  groupName?: string;
}

const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

export function CompactFieldRow({ namespace, row, enumLabels, dense, focused, inputHint, multiline, restorable, extraMeta, groupName }: CompactFieldRowProps) {
  const m = useMessages();
  const t = m.settings.compact;
  const tf = m.settings.configForm;
  const { field, control, readonly, locked, fromFile } = row;
  // 插件级「启用」开关：行名补上组名；危险开关 / 授权确认关闭前确认（后果在确认框里，不进行内）
  const enabledSwitch = enabledSwitchOf(namespace, field, groupName, m);
  const label = enabledSwitch?.label ?? field.uiHint.label;
  const mutation = useConfigMutation(namespace);
  // 草稿（输入类控件）：undefined = 没动，显示服务端值
  const [draft, setDraft] = useState<unknown>(undefined);
  // 乐观值（开关 / 下拉）：改完立即显示，失败回退
  const [optimistic, setOptimistic] = useState<unknown>(undefined);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string>();
  const [jsonOpen, setJsonOpen] = useState(false);
  const savedTimer = useRef<number>();
  // 最近一次已发出的值：回车保存后紧接着失焦不重复发同一个值
  const lastSent = useRef<unknown>(undefined);

  // 服务端值变了（保存成功后缓存失效重拉 / 别处改了）：草稿与乐观值让位；按 JSON 比，数组 / 对象换引用不算变
  const valueKey = JSON.stringify(field.value) ?? '';
  useEffect(() => {
    setDraft(undefined);
    setOptimistic(undefined);
    lastSent.current = undefined;
  }, [valueKey]);
  useEffect(() => () => window.clearTimeout(savedTimer.current), []);

  const pending = mutation.isPending;
  const disabled = readonly || pending;

  const save = (value: unknown, onDone?: () => void): void => {
    if (pending) return;
    setError(undefined);
    lastSent.current = value;
    mutation.mutate(
      { [field.key]: value },
      {
        onSuccess: () => {
          // secret：输入框回到空 + 占位（脱敏形态可能与原来一样，不能指望 valueKey 变化来清）
          if (control === 'secret') setDraft(undefined);
          setSaved(true);
          window.clearTimeout(savedTimer.current);
          savedTimer.current = window.setTimeout(() => setSaved(false), SAVED_FLASH_MS);
          onDone?.();
        },
        onError: (failure) => {
          setOptimistic(undefined);
          lastSent.current = undefined;
          const detail = failure instanceof Error ? failure.message : String(failure);
          setError(detail);
          void message.error(m.common.saveFailed(detail));
        },
      },
    );
  };

  /** 输入类控件的失焦 / 回车提交。 */
  const commit = (): void => {
    if (!shouldSaveOnBlur(control, draft, field.value)) return;
    const next = nextValueOf(control, draft);
    if (lastSent.current !== undefined && sameJson(next, lastSent.current)) return;
    save(next);
  };

  const immediate = (value: unknown): void => {
    setOptimistic(value);
    save(value);
  };

  const renderControl = () => {
    if (readonly && control !== 'switch' && control !== 'select') {
      const text = readonlyTextOf(field, { unset: t.unset, on: m.common.enabled, off: m.common.disabled });
      return (
        <span className="cpm-cfg-readonly" title={text}>
          {text}
        </span>
      );
    }
    switch (control) {
      case 'switch': {
        const checked = optimistic !== undefined ? optimistic === true : field.value === true;
        if (enabledSwitch?.confirmOff !== undefined) {
          return <ConfirmOffSwitch checked={checked} disabled={disabled} loading={pending} confirm={enabledSwitch.confirmOff} onChange={(next) => immediate(next)} aria-label={label} />;
        }
        return <Switch size="small" checked={checked} disabled={disabled} loading={pending} onChange={(next) => immediate(next)} aria-label={label} />;
      }
      case 'select': {
        const current = optimistic !== undefined ? optimistic : field.value;
        return (
          <Select<string>
            size="small"
            style={{ width: CONTROL_WIDTH.select }}
            value={typeof current === 'string' ? current : undefined}
            disabled={disabled}
            options={(field.enumOptions ?? []).map((option) => ({ value: option, label: enumLabels?.[field.key]?.[option] ?? option }))}
            popupMatchSelectWidth={false}
            onChange={(next) => immediate(next)}
            aria-label={field.uiHint.label}
          />
        );
      }
      case 'number':
        return (
          <InputNumber
            size="small"
            style={{ width: CONTROL_WIDTH.number }}
            value={draft !== undefined ? (draft as number | null) : typeof field.value === 'number' ? field.value : undefined}
            disabled={disabled}
            onChange={(next) => setDraft(next)}
            onBlur={commit}
            onPressEnter={commit}
            aria-label={field.uiHint.label}
          />
        );
      case 'text':
        if (multiline === true || isLongText(field.value) || isLongText(draft)) {
          return (
            <>
              <Button size="small" disabled={disabled} onClick={() => setJsonOpen(true)}>
                {t.editText}
              </Button>
              <JsonValueEditor mode="text" open={jsonOpen} title={t.jsonTitle(field.uiHint.label)} value={field.value} saving={pending} onCancel={() => setJsonOpen(false)} onSave={(next) => save(next, () => setJsonOpen(false))} />
            </>
          );
        }
        return (
          <Input
            size="small"
            style={{ width: CONTROL_WIDTH.text }}
            value={draft !== undefined ? String(draft) : typeof field.value === 'string' ? field.value : String(field.value ?? '')}
            // 占位较长、280px 会截断：全文在解释面板首行（inputHint.help），悬停 / 聚焦即见
            placeholder={inputHint?.placeholder}
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onPressEnter={commit}
            aria-label={field.uiHint.label}
          />
        );
      case 'secret': {
        const secret = readSecret(field.value);
        return (
          <Input.Password
            size="small"
            style={{ width: CONTROL_WIDTH.secret }}
            autoComplete="new-password"
            value={typeof draft === 'string' ? draft : ''}
            placeholder={secret.set ? secret.masked : t.unset}
            disabled={disabled}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commit}
            onPressEnter={commit}
            aria-label={field.uiHint.label}
          />
        );
      }
      case 'tags':
        return (
          <Select<string[]>
            mode="tags"
            size="small"
            maxTagCount="responsive"
            style={{ width: CONTROL_WIDTH.tags }}
            value={Array.isArray(draft) ? (draft as string[]) : Array.isArray(field.value) ? (field.value as string[]) : []}
            disabled={disabled}
            open={false}
            tokenSeparators={[]}
            placeholder={tf.tagsPlaceholder}
            onChange={(next) => setDraft(next)}
            onBlur={commit}
            aria-label={field.uiHint.label}
          />
        );
      case 'json':
        return (
          <>
            <Button size="small" disabled={disabled} onClick={() => setJsonOpen(true)}>
              {t.editJson}
            </Button>
            <JsonValueEditor open={jsonOpen} title={t.jsonTitle(field.uiHint.label)} value={field.value} saving={pending} onCancel={() => setJsonOpen(false)} onSave={(parsed) => save(parsed, () => setJsonOpen(false))} />
          </>
        );
    }
  };

  const secretSet = control === 'secret' && !readonly && readSecret(field.value).set;
  const canRestore = restorable === true && !readonly && field.defaultValue !== undefined && !sameJson(field.value, field.defaultValue);
  const className = [
    'cpm-cfg-row',
    `cpm-cfg-kind-${field.kind === 'string[]' ? 'string-list' : field.kind}`,
    `cpm-cfg-tier-${field.uiHint.tier}`,
    `cpm-cfg-source-${field.source ?? 'default'}`,
    focused ? 'cpm-cfg-row-focus' : '',
    readonly ? 'cpm-cfg-row-readonly' : '',
  ]
    .filter((part) => part !== '')
    .join(' ');

  const meta = (
    <>
      {extraMeta}
      {locked && (
        <Tooltip title={field.uiHint.lockReason ?? tf.readonly}>
          <LockOutlined className="cpm-cfg-lock" aria-label={field.uiHint.lockReason ?? tf.readonly} />
        </Tooltip>
      )}
      {!locked && fromFile && (
        <Tooltip title={fileProvidedHint(field)}>
          <span className="cpm-cfg-lock" aria-label={fileProvidedHint(field)}>
            <LockOutlined />
            {tf.fileTag}
          </span>
        </Tooltip>
      )}
      {secretSet && (
        <Popconfirm title={t.clearConfirm} okText={m.common.yes} cancelText={m.common.no} onConfirm={() => save('')}>
          <Button type="link" size="small" disabled={pending} style={{ padding: 0, height: 'auto', fontSize: 12 }}>
            {t.clear}
          </Button>
        </Popconfirm>
      )}
      {canRestore && (
        <Popconfirm title={m.setup.promptFreshness.restoreConfirm} okText={m.setup.promptFreshness.restoreConfirmOk} cancelText={m.common.cancel} onConfirm={() => save(field.defaultValue)}>
          <Button type="link" size="small" className="cpm-cfg-restore" disabled={pending} style={{ padding: 0, height: 'auto', fontSize: 12 }}>
            {m.setup.promptFreshness.restore}
          </Button>
        </Popconfirm>
      )}
      {saved && (
        <span className="cpm-cfg-saved">
          <CheckOutlined /> {t.saved}
        </span>
      )}
      {error !== undefined && (
        <span className="cpm-cfg-error" title={error}>
          {error}
        </span>
      )}
    </>
  );

  return (
    <SettingRow
      className={className}
      data-key={field.key}
      dense={dense}
      label={label}
      helpTitle={label}
      help={fieldHelpText(row, tf.lockReason, inputHint?.help)}
      helpMeta={fieldHelpMeta(namespace, field, t, m.common)}
      meta={meta}
      control={renderControl()}
    />
  );
}
