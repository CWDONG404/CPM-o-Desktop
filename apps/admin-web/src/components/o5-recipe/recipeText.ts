/**
 * 「拉取原生配方」弹窗的纯函数：来源名本地化、失败码 → 六语人话、字段名本地化、值的展示文本、分组与默认勾选。
 * 与组件分开，便于单测（不依赖 React）。
 */
import type { O5RecipeFailure, O5RecipeFieldPreview, O5RecipeGroup, O5RecipePreview, O5RecipeSourceType, O5RecipeSourceView } from '../../types/api';
import { en as enOverlay } from '../../i18n/config/en';
import { getConfigOverlay } from '../../i18n/config';
import type { Locale } from '../../i18n/locale';
import type { Messages } from '../../i18n/messages';
import type { RecipeFailureText } from '../../i18n/messages/zh-CN/o5-recipe';
import { o5Recipe as zhRecipe } from '../../i18n/messages/zh-CN/o5-recipe';

export type RecipeMessages = Messages['settings']['o5Recipe'];

/** 预览里分组的展示顺序（不在可写范围的字段归 other，排最后）。 */
export const GROUP_ORDER: ReadonlyArray<O5RecipeGroup | 'other'> = ['o5', 'prompts', 'router', 'other'];
/** 默认不勾的组：路由器是可选项（改了会换委派语义），要用户主动勾。 */
const OPT_IN_GROUPS: ReadonlySet<O5RecipeGroup> = new Set(['router']);
const BYTES_PER_MB = 1024 * 1024;
const MS_PER_SECOND = 1000;
const JSON_INDENT = 2;

/** 内置来源（编号 + 默认中文名都没改）显示本地化名字；用户改过名字的照原样。 */
export function sourceName(source: Pick<O5RecipeSourceView, 'id' | 'label'>, t: RecipeMessages): string {
  const builtin = zhRecipe.builtinSources as Record<string, string>;
  const localized = (t.builtinSources as Record<string, string>)[source.id];
  return builtin[source.id] === source.label && localized !== undefined ? localized : source.label;
}

export interface FailureView {
  title: string;
  message: string;
  nextStep: string;
  detail?: string;
}

export interface FailureContext {
  kind: O5RecipeSourceType;
  sourceName: string;
  suggestedUrl: string;
}

/** 失败 → 本地化文案（未知失败码回落服务端中文原文）。 */
export function failureView(failure: O5RecipeFailure, context: FailureContext, t: RecipeMessages): FailureView {
  const params = failure.params ?? {};
  const text: RecipeFailureText = {
    kind: context.kind,
    host: params.host ?? '',
    status: params.status !== undefined ? String(params.status) : '',
    seconds: Math.round((params.timeoutMs ?? 0) / MS_PER_SECOND),
    megabytes: Math.round((params.maxBytes ?? 0) / BYTES_PER_MB),
    url: params.url ?? '',
    endpoint: params.endpoint ?? '',
    target: params.target ?? '',
    suggestedUrl: context.suggestedUrl,
    selfSigned: /self[-_ ]?signed/i.test(params.detail ?? ''),
  };
  const message = (t.failures as Record<string, ((p: RecipeFailureText) => string) | undefined>)[failure.code];
  const nextStep = (t.nextSteps as Record<string, ((p: RecipeFailureText) => string) | undefined>)[failure.code];
  const step = (t.steps as Record<string, string>)[failure.step] ?? failure.step;
  const detail = params.detail !== undefined && params.detail !== '' ? params.detail : undefined;
  return {
    title: t.failureTitle(context.sourceName, step),
    message: message !== undefined ? message(text) : failure.message,
    nextStep: nextStep !== undefined ? nextStep(text) : failure.nextStep,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/** 字段名：当前语言的配置覆盖层 → en 覆盖层 → 服务端中文原文。 */
export function fieldLabel(field: Pick<O5RecipeFieldPreview, 'path' | 'label'>, locale: Locale): string {
  if (locale === 'zh-CN') return field.label;
  return getConfigOverlay(locale)?.fields[field.path]?.label ?? enOverlay.fields[field.path]?.label ?? field.label;
}

/** 值 → 展示文本：字符串原样（保留换行）、字符串数组逐段、其余 JSON。空值回 undefined（界面显示「空」）。 */
export function valueText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length === 0) return undefined;
  if (Array.isArray(value) && value.every((item) => typeof item === 'string')) return (value as string[]).join('\n────\n');
  if (typeof value === 'object' && Object.keys(value as object).length === 0) return undefined;
  return typeof value === 'object' ? JSON.stringify(value, null, JSON_INDENT) : String(value);
}

export type FieldGroups = Map<O5RecipeGroup | 'other', O5RecipeFieldPreview[]>;

/** 按 GROUP_ORDER 分组（空组不出现）。 */
export function groupFields(recipe: O5RecipePreview): FieldGroups {
  const groups: FieldGroups = new Map();
  for (const key of GROUP_ORDER) {
    const fields = recipe.fields.filter((field) => (field.group ?? 'other') === key);
    if (fields.length > 0) groups.set(key, fields);
  }
  return groups;
}

/** 默认勾选：有要写字段的组，路由器除外（可选组要用户主动勾）。 */
export function defaultGroups(recipe: O5RecipePreview): O5RecipeGroup[] {
  const groups = new Set<O5RecipeGroup>();
  for (const field of recipe.fields) {
    if (field.status === 'write' && field.group !== undefined && !OPT_IN_GROUPS.has(field.group)) groups.add(field.group);
  }
  return [...groups];
}

/** 勾选组里将写入的字段数。 */
export function writeCount(recipe: O5RecipePreview, groups: readonly O5RecipeGroup[]): number {
  const selected = new Set(groups);
  return recipe.fields.filter((field) => field.status === 'write' && field.group !== undefined && selected.has(field.group)).length;
}
