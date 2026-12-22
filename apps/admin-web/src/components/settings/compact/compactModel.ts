/**
 * 紧凑配置行的纯函数层（无 React；CompactNamespaceRows / AdvancedSettingsLink / store.advancedFieldCount / 单测共用）。
 *
 * - compactRowsOf：descriptor → 要渲染的行（档位 / only / exclude / hidden / visibleWhen / 搜索过滤），保持 descriptor 顺序，不做人为分组；
 *   `only` 给出时按 only 的顺序取字段、不再按档位筛（调用方点名要哪几项就给哪几项）；
 * - controlKindOf：字段 kind → 控件种类（7 种 kind 一一对应）；
 * - 保存判定（静态渲染测不到事件，所以抽成纯函数）：
 *   nextValueOf 把控件吐出的原始值规整成要提交的值（number 清空 = 不提交），
 *   shouldSaveOnBlur 判失焦 / 回车要不要发请求（值没变不发；secret 没输入绝不发）。
 */
import type { ConfigFieldDescriptor, ConfigFieldKind, ConfigNamespaceDescriptor, SecretFieldValue } from '../../../types/api';
import { isFieldVisible, isFileProvided } from '../../ConfigForm';
import { rowHiddenFieldsOf } from '../promptFields';
import type { CompactTier } from '../../../store/advancedSettings';

/** 行里渲染的控件种类。 */
export type CompactControlKind = 'switch' | 'select' | 'number' | 'text' | 'secret' | 'tags' | 'json';

export interface CompactRow {
  field: ConfigFieldDescriptor;
  control: CompactControlKind;
  /** 锁定项（tier=locked）。 */
  locked: boolean;
  /** 值由配置文件提供（source=file）。 */
  fromFile: boolean;
  /** 只读 = 锁定 或 配置文件提供。 */
  readonly: boolean;
}

export interface CompactRowsOptions {
  /** 缺省 common。 */
  tier?: CompactTier;
  /** 只要这些字段（按给定顺序；不存在的 key 忽略；给了就不按档位筛）。 */
  only?: readonly string[];
  exclude?: readonly string[];
  /** 归别处管理、不渲染的字段（调用方传 promptFields.rowHiddenFieldsOf(ns)：能力页 + 系统提示词组接管的）。 */
  hidden?: readonly string[];
  /** 搜索：对标签 / 说明 / 键名做不区分大小写的包含匹配；空白 = 不过滤。 */
  filter?: string;
  /** 末尾追加锁定档（只读）；缺省 tier !== 'common'。 */
  showLocked?: boolean;
  /** visibleWhen 判定用的当前值；缺省取 descriptor 各字段的 value。 */
  values?: Readonly<Record<string, unknown>>;
}

/** 字段 kind → 控件种类。 */
export function controlKindOf(kind: ConfigFieldKind): CompactControlKind {
  switch (kind) {
    case 'boolean':
      return 'switch';
    case 'enum':
      return 'select';
    case 'number':
      return 'number';
    case 'secret':
      return 'secret';
    case 'string[]':
      return 'tags';
    case 'json':
      return 'json';
    case 'string':
      return 'text';
  }
}

/** 搜索匹配：标签 / 说明 / 键名任一包含 filter（不区分大小写）；filter 空白恒 true。 */
export function matchesFilter(field: Pick<ConfigFieldDescriptor, 'key' | 'uiHint'>, filter: string | undefined): boolean {
  const needle = (filter ?? '').trim().toLowerCase();
  if (needle === '') return true;
  return [field.uiHint.label, field.uiHint.help ?? '', field.key].some((text) => text.toLowerCase().includes(needle));
}

/** 档位是否在选择范围内（locked 由 showLocked 单独决定）。 */
function tierSelected(fieldTier: ConfigFieldDescriptor['uiHint']['tier'], tier: CompactTier, showLocked: boolean): boolean {
  if (fieldTier === 'locked') return showLocked;
  if (tier === 'all') return true;
  return fieldTier === tier;
}

/** 当前值表（visibleWhen 判定用）。 */
export function currentValuesOf(fields: readonly ConfigFieldDescriptor[]): Record<string, unknown> {
  return Object.fromEntries(fields.map((field) => [field.key, field.value]));
}

export function toCompactRow(field: ConfigFieldDescriptor): CompactRow {
  const locked = field.uiHint.tier === 'locked';
  const fromFile = isFileProvided(field);
  return { field, control: controlKindOf(field.kind), locked, fromFile, readonly: locked || fromFile };
}

/** descriptor → 紧凑行（顺序 = descriptor 顺序；only 给出时 = only 顺序；锁定档追加在末尾）。 */
export function compactRowsOf(descriptor: ConfigNamespaceDescriptor | undefined, opts: CompactRowsOptions = {}): CompactRow[] {
  if (descriptor === undefined) return [];
  const tier = opts.tier ?? 'common';
  const showLocked = opts.showLocked ?? tier !== 'common';
  const excluded = new Set([...(opts.exclude ?? []), ...(opts.hidden ?? [])]);
  const values = opts.values ?? currentValuesOf(descriptor.fields);
  const passes = (field: ConfigFieldDescriptor): boolean => !excluded.has(field.key) && isFieldVisible(field, values) && matchesFilter(field, opts.filter);
  if (opts.only !== undefined) {
    const picked = opts.only
      .map((key) => descriptor.fields.find((field) => field.key === key))
      .filter((field): field is ConfigFieldDescriptor => field !== undefined && passes(field));
    return picked.map(toCompactRow);
  }
  const selected = descriptor.fields.filter((field) => passes(field) && tierSelected(field.uiHint.tier, tier, showLocked));
  // 锁定档挪到末尾（只读的放最后，别夹在可改的中间）
  const editable = selected.filter((field) => field.uiHint.tier !== 'locked');
  const locked = selected.filter((field) => field.uiHint.tier === 'locked');
  return [...editable, ...locked].map(toCompactRow);
}

/** 某档位下会显示的行数（按钮上的 N；与 compactRowsOf 同口径）。 */
export function compactRowCount(descriptor: ConfigNamespaceDescriptor | undefined, opts: CompactRowsOptions = {}): number {
  return compactRowsOf(descriptor, opts).length;
}

/**
 * 卡片「高级设置（N）」的 N：配置面里没在卡上露出的全部字段（常用 + 高级 + 锁定，扣掉归「能力」页的隐藏项，按 visibleWhen 判显隐）——
 * 与卡片点开的二级弹窗（tier=all + exclude=卡上字段）完全同口径。
 */
export function offCardCount(descriptor: ConfigNamespaceDescriptor | undefined, shown: readonly string[]): number {
  if (descriptor === undefined) return 0;
  return compactRowCount(descriptor, { tier: 'all', showLocked: true, exclude: shown, hidden: rowHiddenFieldsOf(descriptor.namespace) });
}

/** 服务端 secret 字段脱敏形态（{set, masked}）的防御性读取。 */
export function readSecret(value: unknown): SecretFieldValue {
  if (typeof value === 'object' && value !== null) {
    const shaped = value as { set?: unknown; masked?: unknown };
    return { set: shaped.set === true, masked: typeof shaped.masked === 'string' ? shaped.masked : '' };
  }
  return { set: false, masked: '' };
}

const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/**
 * 控件吐出的原始值 → 要提交的值；undefined = 不提交。
 * - number：InputNumber 清空给 null → 不提交（回显原值）；
 * - text：原样（空串也是合法值）；
 * - tags：数组去掉空白项；
 * - secret：空串 = 没输入 → 不提交（清除走单独的「清除」按钮，显式提交空串）。
 */
export function nextValueOf(control: CompactControlKind, raw: unknown): unknown {
  switch (control) {
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) ? raw : undefined;
    case 'tags':
      return Array.isArray(raw) ? raw.map((item) => String(item).trim()).filter((item) => item !== '') : undefined;
    case 'secret':
      return typeof raw === 'string' && raw !== '' ? raw : undefined;
    case 'switch':
      return typeof raw === 'boolean' ? raw : undefined;
    case 'select':
    case 'text':
      return typeof raw === 'string' ? raw : undefined;
    case 'json':
      return raw;
  }
}

/** 失焦 / 回车要不要保存：草稿没动（undefined）不发；规整后为 undefined 不发；与当前值相同不发；secret 只要有输入就发。 */
export function shouldSaveOnBlur(control: CompactControlKind, draft: unknown, current: unknown): boolean {
  if (draft === undefined) return false;
  const next = nextValueOf(control, draft);
  if (next === undefined) return false;
  if (control === 'secret') return true;
  return !same(next, current);
}

/** JSON 草稿解析：成功 {value}，失败 {error}。 */
export function parseJsonDraft(text: string): { value: unknown; error?: undefined } | { value?: undefined; error: string } {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch (failure) {
    return { error: failure instanceof Error ? failure.message : String(failure) };
  }
}

/** 只读展示文本：secret 只给脱敏形态（set → masked，未设置 → unset 文案）；结构化值给单行 JSON；布尔给 on/off 文案。 */
export function readonlyTextOf(field: ConfigFieldDescriptor, text: { unset: string; on: string; off: string }): string {
  if (field.kind === 'secret') {
    const secret = readSecret(field.value);
    return secret.set ? secret.masked : text.unset;
  }
  if (field.kind === 'boolean') return field.value === true ? text.on : text.off;
  if (typeof field.value === 'string') return field.value;
  return JSON.stringify(field.value) ?? '';
}

/** string 字段超过该长度（或含换行）不用单行输入框，改「编辑文本」弹窗（与 ConfigForm 的 TEXTAREA_THRESHOLD 同口径）。 */
export const LONG_TEXT_THRESHOLD = 80;

/** 字符串值是否该走多行编辑器。 */
export function isLongText(value: unknown): boolean {
  return typeof value === 'string' && (value.length > LONG_TEXT_THRESHOLD || value.includes('\n'));
}

/** focusField 高亮持续时长（ms）。 */
export const FOCUS_FLASH_MS = 2400;
/** focusField 目标还没进 DOM 时的重试间隔与次数（约 1.5s）。 */
export const FOCUS_RETRY_MS = 50;
export const FOCUS_RETRY_MAX = 30;
/** 「✓ 已保存」闪现时长（ms）。 */
export const SAVED_FLASH_MS = 1500;
/** 二级弹窗宽度：左栏行列表约 760 + 右栏解释面板 280（主弹窗 1200，叠上去四周仍露出一圈）。 */
export const ADVANCED_MODAL_WIDTH = 1040;
/** 二级弹窗层级：主弹窗在 1000，必须压得住；JSON 编辑器再高一层。 */
export const ADVANCED_MODAL_Z_INDEX = 1100;
export const JSON_EDITOR_Z_INDEX = 1200;
