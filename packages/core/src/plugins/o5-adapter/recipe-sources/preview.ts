/**
 * 配方 → 逐字段预览 / 按组写入。来源只给「<namespace>.<key>: value」，能不能写、写成什么，全在这里按
 * 配置注册表判定（与设置页写入同一套 zod 校验）：
 * - 分组：o5 = o5-adapter.*；prompts = interaction.taskPrompt / interaction.delegationContract / brain.systemPrompt；
 *   router = brain-router.*；其余一律 out-of-scope；
 * - 拒绝写入：键格式不对、当前版本没有的键、端点 / 凭据 / 来源列表 / 插件开关、密钥字段、训练锁定项、值不合法；
 * - 配置文件提供的键（配置文件优先于设置页）标 locked-file，不覆盖；
 * - 与当前生效值相同的标 same，不写（不白涨版本号）。
 * 写入前先把每个 namespace 合并后整体校验一遍，全部通过才逐个写——不会出现「写了一半」。
 */
import { createHash } from 'node:crypto';
import type { z } from 'zod';
import type { O5RecipeEntry, O5RecipeFieldPreview, O5RecipeGroup, O5RecipePreview, O5RecipeRejectCode } from '@cpmo/protocol';
import type { ConfigService } from '../../../services/config';
import { createConfigGateway, type ConfigRegistry } from '../../../services/configurable';
import { recipeSourceConfigFields } from './registry';

const NAMESPACE_O5 = 'o5-adapter';
const NAMESPACE_ROUTER = 'brain-router';
/** 提示词组：三段默认提示词。 */
const PROMPT_FIELDS = new Set([
  'interaction.taskPrompt',
  'interaction.delegationContract',
  'interaction.taskPromptEn',
  'interaction.delegationContractEn',
  'brain.systemPrompt',
]);
/** 配方不能写的键：端点 / 凭据 / 来源列表本身 / 插件总开关 / 安全开关。 */
const NOT_ALLOWED: Readonly<Record<string, ReadonlySet<string>>> = {
  [NAMESPACE_O5]: new Set(['backendWsUrl', 'backendToken', 'recipeSources', 'enabled', 'tlsInsecureSkipVerify']),
};

/**
 * 这个键是否禁止被配方写入：静态名单 ∪ **适配器贡献的配置项**。
 * 贡献键一律不可写——它们是来源自己的凭据 / 读取设置，让配方去改它等于让来源改自己的入口。
 */
function isNotAllowed(namespace: string, key: string): boolean {
  if (NOT_ALLOWED[namespace]?.has(key) === true) return true;
  return namespace === NAMESPACE_O5 && recipeSourceConfigFields().some((field) => field.key === key);
}

/** 字段所属写入分组（不在三组内回 undefined）。 */
export function recipeGroupOf(namespace: string, key: string): O5RecipeGroup | undefined {
  if (namespace === NAMESPACE_O5) return 'o5';
  if (namespace === NAMESPACE_ROUTER) return 'router';
  if (PROMPT_FIELDS.has(`${namespace}.${key}`)) return 'prompts';
  return undefined;
}

/** 键排序后的 JSON（指纹与「是否相同」判定用）。 */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify((value as Record<string, unknown>)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function recipeFingerprint(entry: O5RecipeEntry): string {
  return createHash('sha256').update(stableStringify({ id: entry.id, values: entry.values })).digest('hex').slice(0, 16);
}

export interface RecipeConfigDeps {
  registry: ConfigRegistry;
  service: ConfigService;
}

function rejected(path: string, namespace: string, key: string, label: string, next: unknown, rejectCode: O5RecipeRejectCode, extra: Partial<O5RecipeFieldPreview> = {}): O5RecipeFieldPreview {
  return { path, namespace, key, label, next, status: 'rejected', rejectCode, ...extra };
}

/** 键名形似凭据（apiKey / …Token / secret / password / accessKey）：预览里不回显它的值，按「密钥」拒绝。 */
const CREDENTIAL_KEY_PATTERN = /(api[-_]?key|token$|secret|passw(or)?d|credential|access[-_]?key)/i;

function previewField(path: string, raw: unknown, deps: RecipeConfigDeps): O5RecipeFieldPreview {
  const dot = path.indexOf('.');
  if (dot > 0 && CREDENTIAL_KEY_PATTERN.test(path.slice(dot + 1))) {
    const namespace = path.slice(0, dot);
    const key = path.slice(dot + 1);
    const group = recipeGroupOf(namespace, key);
    const label = deps.registry.get(namespace)?.uiHints[key]?.label ?? path;
    return rejected(path, namespace, key, label, '', 'secret', group !== undefined ? { group } : {});
  }
  if (dot <= 0 || dot === path.length - 1) return rejected(path, '', path, path, raw, 'bad-path');
  const namespace = path.slice(0, dot);
  const key = path.slice(dot + 1);
  const group = recipeGroupOf(namespace, key);
  if (group === undefined) return rejected(path, namespace, key, path, raw, 'out-of-scope');
  const spec = deps.registry.get(namespace);
  const field = spec?.schema.shape[key] as z.ZodTypeAny | undefined;
  if (spec === undefined || field === undefined) return rejected(path, namespace, key, path, raw, 'unknown-key', { group });
  const hint = spec.uiHints[key];
  const label = hint?.label ?? key;
  const defaults = spec.defaults as Record<string, unknown>;
  const current = hint?.secret === true ? undefined : deps.service.get(namespace, key, defaults[key]);
  const base = { group, ...(current !== undefined ? { current } : {}) };
  if (hint?.secret === true) return rejected(path, namespace, key, label, '', 'secret', { group });
  if (isNotAllowed(namespace, key)) return rejected(path, namespace, key, label, raw, 'not-allowed', base);
  if (hint?.tier === 'locked') return rejected(path, namespace, key, label, raw, 'locked', { ...base, ...(hint.lockReason !== undefined ? { reason: hint.lockReason } : {}) });
  const parsed = field.safeParse(raw);
  if (!parsed.success) {
    const reason = parsed.error.issues.map((issue) => [issue.path.join('.'), issue.message].filter((part) => part !== '').join(': ')).join('；');
    return rejected(path, namespace, key, label, raw, 'invalid', { ...base, reason });
  }
  const next = parsed.data as unknown;
  if (deps.service.hasFile(namespace, key)) {
    const sourceFile = deps.service.fileSourceOf(namespace, key) ?? deps.service.configFile;
    return { path, namespace, key, label, ...base, next, status: 'locked-file', ...(sourceFile !== undefined ? { sourceFile } : {}) };
  }
  const status = stableStringify(current) === stableStringify(next) ? 'same' : 'write';
  return { path, namespace, key, label, ...base, next, status };
}

/** 组的展示顺序；组内按设置页同一顺序（提示词按三段固定顺序，其余按注册表字段声明顺序）。 */
const GROUP_RANK: Record<O5RecipeGroup, number> = { o5: 0, prompts: 1, router: 2 };
const UNGROUPED_RANK = 3;
const PROMPT_ORDER = [
  'interaction.taskPrompt',
  'interaction.delegationContract',
  'interaction.taskPromptEn',
  'interaction.delegationContractEn',
  'brain.systemPrompt',
];

/**
 * 字段排序：来源给的顺序不可靠（有的来源按键名排序后下发），统一按「组 → 设置页顺序」排，
 * 用户在预览里看到的顺序与设置页一致。
 */
function sortFields(fields: O5RecipeFieldPreview[], deps: RecipeConfigDeps): O5RecipeFieldPreview[] {
  const rankOf = (field: O5RecipeFieldPreview, index: number): [number, number, number] => {
    const group = field.group !== undefined ? GROUP_RANK[field.group] : UNGROUPED_RANK;
    const prompt = PROMPT_ORDER.indexOf(field.path);
    const keys = Object.keys(deps.registry.get(field.namespace)?.schema.shape ?? {});
    const position = prompt >= 0 ? prompt : keys.indexOf(field.key);
    return [group, position >= 0 ? position : Number.MAX_SAFE_INTEGER, index];
  };
  return fields
    .map((field, index) => ({ field, rank: rankOf(field, index) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2])
    .map((item) => item.field);
}

export function previewRecipe(entry: O5RecipeEntry, deps: RecipeConfigDeps): O5RecipePreview {
  return {
    id: entry.id,
    label: entry.label,
    ...(entry.description !== undefined ? { description: entry.description } : {}),
    default: entry.default === true,
    ...(entry.notes !== undefined ? { notes: entry.notes } : {}),
    fingerprint: recipeFingerprint(entry),
    fields: sortFields(
      Object.entries(entry.values).map(([path, raw]) => previewField(path, raw, deps)),
      deps,
    ),
  };
}

export interface RecipeWritePlan {
  /** 按 namespace 分好的待写值。 */
  writes: Map<string, Record<string, unknown>>;
  skipped: Array<{ path: string; status: O5RecipeFieldPreview['status'] | 'unselected'; rejectCode?: O5RecipeRejectCode }>;
}

export function planRecipeWrite(preview: O5RecipePreview, groups: readonly O5RecipeGroup[]): RecipeWritePlan {
  const selected = new Set(groups);
  const writes = new Map<string, Record<string, unknown>>();
  const skipped: RecipeWritePlan['skipped'] = [];
  for (const field of preview.fields) {
    if (field.group === undefined || !selected.has(field.group)) {
      skipped.push({ path: field.path, status: 'unselected' });
      continue;
    }
    if (field.status !== 'write') {
      skipped.push({ path: field.path, status: field.status, ...(field.rejectCode !== undefined ? { rejectCode: field.rejectCode } : {}) });
      continue;
    }
    writes.set(field.namespace, { ...(writes.get(field.namespace) ?? {}), [field.key]: field.next });
  }
  return { writes, skipped };
}

/** 先整体校验每个 namespace（合并当前值后跑 zod），全部通过才逐个写；返回各 namespace 新版本号。 */
export function executeRecipeWrite(plan: RecipeWritePlan, deps: RecipeConfigDeps): Record<string, number> {
  for (const [namespace, values] of plan.writes) {
    const spec = deps.registry.get(namespace);
    if (spec === undefined) throw new Error(`配置面 ${namespace} 不存在`);
    const merged = { ...(spec.defaults as Record<string, unknown>), ...deps.service.getNamespace(namespace), ...values };
    const parsed = spec.schema.safeParse(merged);
    if (!parsed.success) {
      throw new Error(`${namespace} 校验不通过：${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('；')}`);
    }
  }
  const gateway = createConfigGateway(deps.registry, deps.service);
  const versions: Record<string, number> = {};
  for (const [namespace, values] of plan.writes) {
    versions[namespace] = gateway.update(namespace, values).version;
  }
  return versions;
}
