/**
 * 通用配置表单 —— 全站唯一，schema 驱动渲染（architecture.md §10.5 复用纪律）。
 *
 * - 字段类型：string / number / boolean / enum / string[] / json（textarea 兜底，保存时校验）/
 *   secret（Input.Password；服务端只回脱敏形态，未动的字段绝不随表单提交覆盖）；
 * - 三档分层（界面复杂度纪律）：常用直出、高级进折叠面板、锁定只读 + 锁定原因 tooltip；
 * - 配置文件优先（file-first）：source='file' 的字段由配置文件提供，只读（同锁定项的只读控件）+
 *   「配置文件」标签（tooltip 指明具体文件）；保存 / 测试连接一律跳过——服务端对它们拒写（400）；
 * - 字段说明：就地渲染（Form.Item extra；JSON 校验错误优先）。设置里的配置项不走本表单（紧凑行 + 侧边解释面板，见 settings/compact），
 *   本表单只剩引导向导等子集形态在用；
 * - 只提交发生变化的字段，保存由父组件（useConfigMutation）执行；
 * - 子集形态（引导向导 / 快速开始用）：`only` 只渲染指定字段（按给定顺序平铺，不分档），`submitLabel` 换按钮文案，
 *   `extraActions` 在按钮行追加动作（如「跳过」）；
 * - 定位：`focusField` 挂载后滚到该字段并高亮两秒（就绪体检 / 深链 ?field= 落点；字段在高级档时自动展开折叠）；
 * - 字段提醒：`fieldNotices` 给某些字段在输入框上方挂一条提醒（如「提示词可能已过期」，由面板按体检结果给）；
 * - 协议联动提示：o5-adapter 两个音频键在草稿协议为 semantic-v4 时给占位与说明首行（本机 WAV / builtin:，voiceProviders.localAudioHintOf）；
 * - 联动显示：uiHint.visibleWhen（如语音转写的本机 / 外部两套字段按「转写方式」切换）按表单当前草稿值决定显不显示，
 *   切换下拉即时生效；只影响显示，隐藏的字段原值不动、也不随表单提交；
 * - 预填草稿：`initialValues`（设置 › 模型 › 后台任务模型卡选服务商预设时传 {endpoint, model}）只改**草稿**：
 *   挂载时与 prop 变化时写入，只覆盖用户没动过的字段（草稿仍等于服务端值、或等于上一份预设填进去的值），用户手填的值不碰；
 *   保存仍按「草稿 ≠ 服务端值」只提交变更字段，语义不变（纯函数 mergeInitialValues，有单测）；
 * - 文案：组件内走 useMessages().settings.configForm；`fileProvidedHint` / `fileLockHint` 是纯函数（设置页以外多处调用），
 *   用 getMessages(useLocaleStore.getState().locale) 同步读当前语言，签名不变。字段标签 / 说明本身来自注册表（已按语言覆盖）。
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { DownOutlined, LockOutlined } from '@ant-design/icons';
import { Button, Collapse, Form, Input, InputNumber, Select, Space, Switch, Tag, Tooltip, Typography } from 'antd';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor, SecretFieldValue } from '../types/api';
import { useLocaleStore } from '../i18n/locale';
import { getMessages, useMessages, type Messages } from '../i18n/messages';
import { ACCENT, ACCENT_SOFT_BG, TEXT_SECONDARY } from '../theme/tokens';
import { localAudioHintOf } from './settings/models/voiceProviders';

const { TextArea } = Input;

/** string 字段超过该长度（或含换行）改用多行输入。 */
const TEXTAREA_THRESHOLD = 80;
const JSON_INDENT = 2;
/** focusField 高亮持续时长（ms）。 */
const FOCUS_FLASH_MS = 2400;
/** focusField 目标还没进 DOM（高级档折叠展开中）时的重试间隔与次数。 */
const FOCUS_RETRY_MS = 50;
const FOCUS_RETRY_MAX = 30;

export interface ConfigFormProps {
  descriptor: ConfigNamespaceDescriptor;
  saving: boolean;
  /** 仅收到发生变化的字段。 */
  onSave: (changed: Record<string, unknown>) => void;
  /** 连通性真检测（descriptor.checkable 时由面板注入）：收到当前表单草稿（含未保存修改与密钥明文）。 */
  onCheck?: (draft: Record<string, unknown>) => void;
  checking?: boolean;
  /** 只渲染这些字段（按给定顺序平铺、不分常用/高级档）；缺省渲染全部。不存在的 key 忽略。 */
  only?: readonly string[];
  /** 保存按钮文案（缺省 common.save）。 */
  submitLabel?: string;
  /** 按钮行追加的动作（渲染在保存 / 测试连接之后）。 */
  extraActions?: ReactNode;
  /** 挂载后滚到该字段并短暂高亮（深链 ?field= / 就绪体检落点）。 */
  focusField?: string;
  /** 字段提醒（key = 字段名）：渲染在该字段输入框上方。 */
  fieldNotices?: Readonly<Record<string, ReactNode>>;
  /** 枚举选项的显示名（字段名 → 取值 → 当前语言的名字）；没给的选项显示取值本身。只改显示，提交的仍是取值。 */
  enumLabels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 预填草稿（服务商预设等）：只覆盖用户没动过的字段；secret / json / 锁定 / 配置文件提供的字段不碰。 */
  initialValues?: Readonly<Record<string, unknown>>;
}

function toJsonText(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT) ?? '';
}

function initialValues(fields: ConfigFieldDescriptor[]): Record<string, unknown> {
  return Object.fromEntries(fields.map((field) => [field.key, field.value]));
}

const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/**
 * 预填草稿的合并规则（纯函数）：对 preset 里的每个键，字段存在且可编辑（非 secret / json / 锁定 / 配置文件提供）、
 * 且当前草稿「没被用户动过」——仍等于服务端值，或等于上一份预设（previous）填进去的值——才覆盖；其余原样保留。
 */
export function mergeInitialValues(
  values: Readonly<Record<string, unknown>>,
  preset: Readonly<Record<string, unknown>> | undefined,
  fields: readonly ConfigFieldDescriptor[],
  previous: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  if (preset === undefined) return { ...values };
  const next: Record<string, unknown> = { ...values };
  for (const [key, value] of Object.entries(preset)) {
    const field = fields.find((candidate) => candidate.key === key);
    if (field === undefined || field.kind === 'secret' || field.kind === 'json' || field.uiHint.tier === 'locked' || isFileProvided(field)) continue;
    const current = values[key];
    const untouched = same(current, field.value) || (key in previous && same(current, previous[key]));
    if (untouched) next[key] = value;
  }
  return next;
}

function initialJsonDrafts(fields: ConfigFieldDescriptor[]): Record<string, string> {
  return Object.fromEntries(
    fields.filter((field) => field.kind === 'json').map((field) => [field.key, toJsonText(field.value)]),
  );
}

/** 服务端 secret 字段脱敏形态（{set, masked}）的防御性读取。 */
function readSecretValue(value: unknown): SecretFieldValue {
  if (typeof value === 'object' && value !== null) {
    const shaped = value as { set?: unknown; masked?: unknown };
    return { set: shaped.set === true, masked: typeof shaped.masked === 'string' ? shaped.masked : '' };
  }
  return { set: false, masked: '' };
}

// ─── 配置文件优先：来源判定与提示文案（设置页以外的配置写入点共用） ─────────────

type ConfigFormText = Messages['settings']['configForm'];

/** 纯函数里同步取当前语言的表单文案（非 React 上下文，不能用 hook）。 */
function currentText(): ConfigFormText {
  return getMessages(useLocaleStore.getState().locale).settings.configForm;
}

/** 字段值是否由配置文件提供（配置文件 > 设置页 > 默认：这类字段在设置页只读，服务端拒写）。 */
export function isFileProvided(field: Pick<ConfigFieldDescriptor, 'source'> | undefined): boolean {
  return field?.source === 'file';
}

/** 「配置文件」标签 tooltip：由哪个文件提供 + 优先级口径 + 怎么改。 */
export function fileProvidedHint(field: Pick<ConfigFieldDescriptor, 'sourceFile'>): string {
  const t = currentText();
  return t.fileProvidedHint(field.sourceFile ?? t.configFile);
}

/**
 * descriptor 里若干键中由配置文件提供的那些 → 一句提示（控件禁用时的 tooltip）；都不是文件来源回 undefined。
 * 例：「会话链路模式」由 ~/.cpm-harness/config.json 提供；配置文件优先于设置页，改文件后重启生效
 */
export function fileLockHint(descriptor: ConfigNamespaceDescriptor | undefined, keys: string[]): string | undefined {
  const owned = (descriptor?.fields ?? []).filter((field) => keys.includes(field.key) && isFileProvided(field));
  if (owned.length === 0) return undefined;
  const t = currentText();
  const labels = owned.map((field) => field.uiHint.label);
  const files = [...new Set(owned.map((field) => field.sourceFile ?? t.configFile))];
  return t.fileLockHint(labels, files);
}

/** 联动显示判定（uiHint.visibleWhen）：values 是表单当前草稿（含未保存的改动）。没有条件的字段恒显示。 */
export function isFieldVisible(field: Pick<ConfigFieldDescriptor, 'uiHint'>, values: Readonly<Record<string, unknown>>): boolean {
  const condition = field.uiHint.visibleWhen;
  if (condition === undefined) return true;
  const current = values[condition.key];
  return typeof current === 'string' && condition.equals.includes(current);
}

/** 只读展示值（锁定项 / 配置文件提供的项共用）：secret 只给脱敏形态，结构化值给 JSON。 */
function readonlyText(field: ConfigFieldDescriptor, t: ConfigFormText, none: string): string {
  if (field.kind === 'secret') {
    const secret = readSecretValue(field.value);
    return secret.set ? t.secretSet(secret.masked) : none;
  }
  return field.kind === 'json' || typeof field.value !== 'string' ? toJsonText(field.value) : field.value;
}

/** 字段说明（Form.Item extra）：有协议联动首行（lead）时分两行、首行在上；没有就是注册表说明本身。 */
export function fieldExtraOf(help: string | undefined, lead: string | undefined): ReactNode {
  if (lead === undefined || lead === '') return help;
  return (
    <>
      <div>{lead}</div>
      {help !== undefined && help !== '' && <div>{help}</div>}
    </>
  );
}

export function ConfigForm({ descriptor, saving, onSave, onCheck, checking, only, submitLabel, extraActions, focusField, fieldNotices, enumLabels, initialValues: preset }: ConfigFormProps) {
  const m = useMessages();
  const t = m.settings.configForm;
  // 预填草稿：首帧就带上（静态渲染也能看到），之后 prop 变化时按 mergeInitialValues 规则覆盖没动过的字段
  const appliedPreset = useRef<Readonly<Record<string, unknown>>>(preset ?? {});
  const [values, setValues] = useState<Record<string, unknown>>(() => mergeInitialValues(initialValues(descriptor.fields), preset, descriptor.fields));
  const [jsonDrafts, setJsonDrafts] = useState<Record<string, string>>(() => initialJsonDrafts(descriptor.fields));
  const [jsonErrors, setJsonErrors] = useState<Record<string, string>>({});
  // secret 草稿：undefined = 用户未动（绝不随表单提交）；'' = 用户显式清除（回退环境变量）
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  useEffect(() => {
    if (preset === undefined || preset === appliedPreset.current) return;
    const previous = appliedPreset.current;
    appliedPreset.current = preset;
    setValues((prev) => mergeInitialValues(prev, preset, descriptor.fields, previous));
  }, [preset, descriptor.fields]);

  const fields = descriptor.fields;
  // 子集形态：按 only 顺序取字段（不存在的 key 忽略），平铺不分档
  const subset = useMemo(
    () =>
      only === undefined
        ? undefined
        : only.map((key) => fields.find((field) => field.key === key)).filter((field): field is ConfigFieldDescriptor => field !== undefined),
    [fields, only],
  );

  const groups = useMemo(
    () => ({
      common: fields.filter((field) => field.uiHint.tier === 'common'),
      advanced: fields.filter((field) => field.uiHint.tier === 'advanced'),
      locked: fields.filter((field) => field.uiHint.tier === 'locked'),
    }),
    [fields],
  );

  // 定位：焦点字段在高级档时先展开折叠；挂载后滚到该字段并高亮一小会
  const focusInAdvanced = focusField !== undefined && groups.advanced.some((field) => field.key === focusField);
  const [advancedOpen, setAdvancedOpen] = useState<boolean>(focusInAdvanced);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focusField === undefined) return;
    // 页内切换到高级档字段（如体检行点「去补 TTS Prompt 音频」时表单已挂载）：先把折叠面板打开
    if (groups.advanced.some((field) => field.key === focusField)) setAdvancedOpen(true);
    // 高级档字段在折叠面板展开动画期间还没进 DOM：短周期重试直到找到（最多约 1.5s）
    let attempts = 0;
    let retryTimer: number | undefined;
    let clearTimer: number | undefined;
    const tryFocus = (): void => {
      const target = rootRef.current?.querySelector<HTMLElement>(`[data-config-field="${focusField}"]`);
      if (target === null || target === undefined) {
        if (attempts++ < FOCUS_RETRY_MAX) retryTimer = window.setTimeout(tryFocus, FOCUS_RETRY_MS);
        return;
      }
      target.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setFlashKey(focusField);
      clearTimer = window.setTimeout(() => setFlashKey(null), FOCUS_FLASH_MS);
    };
    tryFocus();
    return () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(clearTimer);
    };
  }, [focusField, groups.advanced]);

  const setValue = (key: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [key]: value }));
  };

  /** 收集当前草稿（json 校验 + secret 只取用户实际输入）。失败返回 null。 */
  const collectDraft = (): Record<string, unknown> | null => {
    const merged: Record<string, unknown> = { ...values };
    const errors: Record<string, string> = {};
    for (const [key, draft] of Object.entries(jsonDrafts)) {
      try {
        merged[key] = JSON.parse(draft) as unknown;
      } catch {
        errors[key] = t.invalidJson;
      }
    }
    setJsonErrors(errors);
    if (Object.keys(errors).length > 0) return null;
    return merged;
  };

  const handleSave = () => {
    const merged = collectDraft();
    if (merged === null) return;
    const changed: Record<string, unknown> = {};
    for (const field of fields) {
      // 锁定项与配置文件提供的项只读：绝不随表单提交（服务端会 400 拒写）
      if (field.uiHint.tier === 'locked' || isFileProvided(field)) continue;
      if (field.kind === 'secret') {
        // 只发用户实际输入的值：未动的 secret 字段不随表单提交覆盖；空串 = 清除（回退环境变量）
        const draft = secretDrafts[field.key];
        if (draft !== undefined) changed[field.key] = draft;
        continue;
      }
      const next = merged[field.key];
      if (JSON.stringify(next) !== JSON.stringify(field.value)) changed[field.key] = next;
    }
    onSave(changed);
  };

  /** 测试连接：把「未保存的改动 + 刚输入的密钥明文」作为草稿交给真检测。 */
  const handleCheck = () => {
    if (!onCheck) return;
    const merged = collectDraft();
    if (merged === null) return;
    const draft: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.uiHint.tier === 'locked' || isFileProvided(field)) continue;
      if (field.kind === 'secret') {
        const secretDraft = secretDrafts[field.key];
        if (secretDraft !== undefined && secretDraft !== '') draft[field.key] = secretDraft;
        continue;
      }
      const next = merged[field.key];
      if (JSON.stringify(next) !== JSON.stringify(field.value)) draft[field.key] = next;
    }
    onCheck(draft);
  };

  // 协议联动的输入提示（o5-adapter 两个音频键在 semantic-v4 下读本机 WAV / builtin:，引导「语音模型」步就有 dialect + TTS Prompt）：
  // 协议取表单草稿，切下拉即时换；v3 / 其余配置面 → undefined，照旧
  const draftDialect = typeof values.dialect === 'string' ? values.dialect : undefined;
  const inputHintOf = (key: string) => localAudioHintOf(descriptor.namespace, key, draftDialect, t.o5LocalAudio);

  const renderEditor = (field: ConfigFieldDescriptor) => {
    const value = values[field.key];
    switch (field.kind) {
      case 'boolean':
        return <Switch checked={Boolean(value)} onChange={(checked) => setValue(field.key, checked)} />;
      case 'number':
        return (
          <InputNumber
            style={{ width: 240 }}
            value={typeof value === 'number' ? value : undefined}
            onChange={(next) => setValue(field.key, next)}
          />
        );
      case 'enum':
        return (
          <Select
            style={{ width: 240 }}
            value={typeof value === 'string' ? value : undefined}
            options={(field.enumOptions ?? []).map((option) => ({ value: option, label: enumLabels?.[field.key]?.[option] ?? option }))}
            onChange={(next) => setValue(field.key, next)}
          />
        );
      case 'string[]':
        return (
          <Select
            mode="tags"
            style={{ width: '100%' }}
            value={Array.isArray(value) ? (value as string[]) : []}
            open={false}
            tokenSeparators={[]}
            placeholder={t.tagsPlaceholder}
            onChange={(next) => setValue(field.key, next)}
          />
        );
      case 'json':
        return (
          <TextArea
            autoSize={{ minRows: 3, maxRows: 12 }}
            value={jsonDrafts[field.key] ?? ''}
            status={jsonErrors[field.key] ? 'error' : undefined}
            onChange={(event) => setJsonDrafts((prev) => ({ ...prev, [field.key]: event.target.value }))}
          />
        );
      case 'secret': {
        // 服务端只回脱敏形态 {set, masked}：占位提示当前状态，输入框恒从空开始
        const secret = readSecretValue(field.value);
        return (
          <Input.Password
            style={{ width: '100%' }}
            autoComplete="new-password"
            value={secretDrafts[field.key] ?? ''}
            placeholder={secret.set ? t.secretPlaceholderSet(secret.masked) : t.secretPlaceholderUnset}
            onChange={(event) => setSecretDrafts((prev) => ({ ...prev, [field.key]: event.target.value }))}
          />
        );
      }
      default: {
        const text = typeof value === 'string' ? value : String(value ?? '');
        if (text.length > TEXTAREA_THRESHOLD || text.includes('\n')) {
          return (
            <TextArea
              autoSize={{ minRows: 2, maxRows: 10 }}
              value={text}
              onChange={(event) => setValue(field.key, event.target.value)}
            />
          );
        }
        return <Input value={text} placeholder={inputHintOf(field.key)?.placeholder} onChange={(event) => setValue(field.key, event.target.value)} />;
      }
    }
  };

  const renderField = (field: ConfigFieldDescriptor) => {
    const locked = field.uiHint.tier === 'locked';
    // 来源标记：值由配置文件提供（配置文件 > 设置页 > 默认）→ 只读；改文件后重启生效
    const fromFile = !locked && isFileProvided(field);
    const readonly = locked || fromFile;
    const label = locked ? (
      <Space size={4}>
        {field.uiHint.label}
        <Tooltip title={field.uiHint.lockReason ?? t.readonly}>
          <LockOutlined style={{ color: TEXT_SECONDARY }} />
        </Tooltip>
      </Space>
    ) : (
      <Space size={4}>
        {field.uiHint.label}
        {fromFile && (
          <Tooltip title={fileProvidedHint(field)}>
            <Tag color="geekblue" style={{ marginInlineStart: 4 }}>
              {t.fileTag}
            </Tag>
          </Tooltip>
        )}
      </Space>
    );
    const item = (
      <Form.Item
        label={label}
        extra={jsonErrors[field.key] ?? fieldExtraOf(field.uiHint.help, inputHintOf(field.key)?.help)}
        validateStatus={jsonErrors[field.key] ? 'error' : undefined}
        style={{ marginBottom: 0 }}
      >
        {readonly ? (
          <TextArea autoSize={{ minRows: 1, maxRows: 8 }} readOnly disabled value={readonlyText(field, t, m.common.none)} />
        ) : (
          renderEditor(field)
        )}
      </Form.Item>
    );
    // 每个字段一个定位容器（data-config-field：focusField 滚动 / 高亮落点；antd Form.Item 的外边距挪到容器上）
    const notice = fieldNotices?.[field.key];
    const body =
      notice !== undefined ? (
        <>
          <div style={{ marginBottom: 8 }}>{notice}</div>
          {item}
        </>
      ) : (
        item
      );
    const flashing = flashKey === field.key;
    const wrapperStyle: CSSProperties = {
      marginBottom: 24,
      borderRadius: 10,
      transition: 'box-shadow 0.35s ease, background-color 0.35s ease, padding 0.35s ease',
      ...(flashing ? { boxShadow: `0 0 0 2px ${ACCENT}, 0 0 0 6px ${ACCENT_SOFT_BG}`, background: ACCENT_SOFT_BG, padding: '8px 10px' } : {}),
    };
    return (
      <div key={field.key} data-config-field={field.key} className="cpm-config-field" style={wrapperStyle}>
        {body}
      </div>
    );
  };

  const actions = (
    <Form.Item style={{ marginBottom: 0 }}>
      <Space wrap>
        <Button type="primary" loading={saving} onClick={handleSave}>
          {submitLabel ?? m.common.save}
        </Button>
        {descriptor.checkable && onCheck && (
          <Button loading={checking} onClick={handleCheck}>
            {m.common.testConnection}
          </Button>
        )}
        {extraActions}
      </Space>
    </Form.Item>
  );

  // 联动显示：按草稿值过滤（切换「转写方式」这类开关即时换一套字段）
  const visible = (field: ConfigFieldDescriptor): boolean => isFieldVisible(field, values);

  // 子集形态：平铺指定字段 + 按钮行
  if (subset !== undefined) {
    return (
      <div ref={rootRef}>
        <Form layout="vertical">
          {subset.filter(visible).map(renderField)}
          {actions}
        </Form>
      </div>
    );
  }

  const advancedVisible = groups.advanced.filter(visible);
  return (
    <div ref={rootRef}>
      <Form layout="vertical">
        {groups.common.filter(visible).map(renderField)}
        {advancedVisible.length > 0 && (
          <Collapse
            ghost
            activeKey={advancedOpen ? ['advanced'] : []}
            onChange={(keys) => setAdvancedOpen((Array.isArray(keys) ? keys : [keys]).includes('advanced'))}
            expandIcon={({ isActive }) => <DownOutlined rotate={isActive ? 180 : 0} />}
            items={[
              {
                key: 'advanced',
                label: <Typography.Text type="secondary">{t.advanced(advancedVisible.length)}</Typography.Text>,
                children: advancedVisible.map(renderField),
              },
            ]}
          />
        )}
        {groups.locked.filter(visible).length > 0 && (
          <>
            <Typography.Text type="secondary">{t.locked}</Typography.Text>
            <div style={{ marginTop: 8 }}>{groups.locked.filter(visible).map(renderField)}</div>
          </>
        )}
        {actions}
      </Form>
    </div>
  );
}
