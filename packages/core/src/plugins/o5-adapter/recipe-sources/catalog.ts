/**
 * 配方目录 JSON 的结构校验（配置中心类来源的配置项内容 / 静态目录文件 / 部署自报转换结果共用）。
 *
 * 只校验目录骨架（recipes[] 每项的 id / label / values 等）；values 里每个字段能不能写、值合不合法，
 * 由 preview.ts 按配置注册表逐字段判定（不认识的字段拒绝写入，而不是让整份目录作废）。
 * 目录根与配方项上的未知字段一律忽略（向前兼容：新版目录多带说明字段不影响旧客户端）。
 */
import { z } from 'zod';
import type { O5RecipeCatalog, O5RecipeEntry } from '@cpmo/protocol';

/** 当前目录格式版本；更高版本照样按 v1 骨架尽力解析。 */
export const RECIPE_CATALOG_VERSION = 1;
/** 单个目录最多几份配方（防止异常大的目录把预览撑爆）。 */
export const RECIPE_CATALOG_MAX_RECIPES = 50;
/** 单份配方最多几个字段。 */
export const RECIPE_MAX_VALUES = 100;
/** 配方编号：小写字母数字开头，可含 . _ -，最长 64。 */
export const RECIPE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RECIPE_LABEL_MAX = 80;
const RECIPE_DESCRIPTION_MAX = 2_000;
const RECIPE_NOTES_MAX = 4_000;
/** 报错时最多列几条（再多也说不清，先改前几条）。 */
const MAX_REPORTED_ISSUES = 8;

const recipeEntrySchema = z.object({
  id: z.string().regex(RECIPE_ID_PATTERN, '配方编号只能用小写字母、数字和 . _ -（字母或数字开头，最长 64）'),
  label: z.string().trim().min(1, '配方名称不能为空').max(RECIPE_LABEL_MAX, `配方名称最长 ${RECIPE_LABEL_MAX} 字`),
  description: z.string().max(RECIPE_DESCRIPTION_MAX, `说明最长 ${RECIPE_DESCRIPTION_MAX} 字`).optional(),
  default: z.boolean().optional(),
  values: z
    .record(z.unknown())
    .refine((values) => Object.keys(values).length > 0, '配方至少要有一个字段')
    .refine((values) => Object.keys(values).length <= RECIPE_MAX_VALUES, `一份配方最多 ${RECIPE_MAX_VALUES} 个字段`),
  notes: z.string().max(RECIPE_NOTES_MAX, `备注最长 ${RECIPE_NOTES_MAX} 字`).optional(),
});

const recipeCatalogSchema = z.object({
  version: z.number().int().positive().optional(),
  recipes: z
    .array(z.unknown())
    .min(1, '目录里没有任何配方')
    .max(RECIPE_CATALOG_MAX_RECIPES, `目录最多 ${RECIPE_CATALOG_MAX_RECIPES} 份配方`),
});

export type RecipeCatalogParse =
  | { ok: true; catalog: O5RecipeCatalog; warnings: string[] }
  | { ok: false; empty: boolean; errors: string[] };

function describeIssues(prefix: string, error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = [prefix, ...issue.path.map(String)].filter((part) => part !== '').join('.');
    return where !== '' ? `${where}：${issue.message}` : issue.message;
  });
}

/**
 * 校验并规整一份目录：
 * - 骨架不对（不是对象 / 没有 recipes / recipes 为空）→ ok=false（empty=true 表示目录本身是空的）；
 * - 单份配方不合法 → 整份配方跳过并记一条 warning（其余配方照常可用）；全部不合法 → ok=false；
 * - 重复 id → 后出现的跳过；多个 default → 只认第一个；
 * - 默认配方排第一，其余保持目录顺序。
 */
export function parseRecipeCatalog(json: unknown): RecipeCatalogParse {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    return { ok: false, empty: false, errors: ['目录必须是 JSON 对象（形如 {"version":1,"recipes":[…]}）'] };
  }
  const root = recipeCatalogSchema.safeParse(json);
  if (!root.success) {
    const recipes = (json as { recipes?: unknown }).recipes;
    const empty = Array.isArray(recipes) && recipes.length === 0;
    return { ok: false, empty, errors: describeIssues('', root.error).slice(0, MAX_REPORTED_ISSUES) };
  }
  const warnings: string[] = [];
  const errors: string[] = [];
  const recipes: O5RecipeEntry[] = [];
  const seen = new Set<string>();
  root.data.recipes.forEach((raw, index) => {
    const parsed = recipeEntrySchema.safeParse(raw);
    if (!parsed.success) {
      const issues = describeIssues(`recipes[${index}]`, parsed.error);
      errors.push(...issues);
      warnings.push(`第 ${index + 1} 份配方不合法，已跳过：${issues.slice(0, 2).join('；')}`);
      return;
    }
    const entry = parsed.data;
    if (seen.has(entry.id)) {
      warnings.push(`配方编号 ${entry.id} 重复，第 ${index + 1} 份已跳过`);
      return;
    }
    seen.add(entry.id);
    recipes.push({
      id: entry.id,
      label: entry.label.trim(),
      ...(entry.description !== undefined ? { description: entry.description } : {}),
      ...(entry.default === true ? { default: true } : {}),
      values: entry.values,
      ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
    });
  });
  if (recipes.length === 0) {
    return { ok: false, empty: false, errors: errors.slice(0, MAX_REPORTED_ISSUES) };
  }
  const defaults = recipes.filter((entry) => entry.default === true);
  if (defaults.length > 1) {
    warnings.push(`目录里有 ${defaults.length} 份默认配方，只认第一份（${defaults[0]!.id}）`);
    for (const extra of defaults.slice(1)) delete extra.default;
  }
  const ordered = [...recipes.filter((entry) => entry.default === true), ...recipes.filter((entry) => entry.default !== true)];
  return {
    ok: true,
    catalog: { version: root.data.version ?? RECIPE_CATALOG_VERSION, recipes: ordered },
    warnings,
  };
}
