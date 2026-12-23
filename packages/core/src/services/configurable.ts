/**
 * 配置驱动抽象（architecture.md §10.5 复用纪律）：
 *
 * - ConfigSpec：插件声明 { namespace, schema(zod), defaults, uiHints(三档分层) }；
 * - ConfigRegistry：插件把配置面注册进来，管理界面据此枚举并自动渲染表单；
 * - ConfigurablePlugin：各插件继承的基类 —— 注册 spec、种子默认值、
 *   缓存当前配置并订阅变更热生效；
 * - createConfigGateway：admin-server 的配置网关实现（zod 校验 + locked 拒写 + 配置文件提供的键拒写 + 脱敏导出）。
 *
 * 取值优先级：配置文件（仅文件里实际写了的键）> 配置中心(DB，设置页写入) > 代码默认值。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import {
  ConfigNamespaceNotFoundError,
  ConfigValidationError,
  type ConfigCheckResult,
  type ConfigExportResult,
  type ConfigFieldDescriptor,
  type ConfigFieldKind,
  type ConfigFieldUiHint,
  type ConfigGateway,
  type ConfigNamespaceDescriptor,
  type ConfigValueSource,
  type SecretFieldValue,
} from '@cpmo/protocol';
import { CONFIG_INITIAL_VERSION } from '../constants';
import type { ConfigService } from './config';
import { convergePromptDefaults } from './prompt-defaults';
import {
  buildConfigExportDocument,
  buildConfigExportTree,
  isSensitiveKeyName,
  redactConfigTree,
  type ConfigExportNamespaceSpec,
} from './config-redact';

declare module 'cordis' {
  interface Context {
    configCenter: ConfigService;
    configRegistry: ConfigRegistry;
  }
}

/** 任意 zod object schema（各插件的具体 schema 是它的子类型）。 */
export type AnyConfigSchema = z.ZodObject<z.ZodRawShape>;

/** 检测器内取密钥：草稿明文 > 配置文件 > 配置中心 > 环境变量（草稿之后与运行时 resolveSecret 同序）。 */
export type CheckSecretResolver = (key: string, envVar: string) => string | undefined;

/**
 * 连通性真检测器：拿「合并后的生效配置」真发一次请求。
 * 网络/鉴权失败请返回 ok:false + 指路 detail，不要抛错（抛错按内部异常兜底）。
 */
export type ConfigChecker = (
  config: Record<string, unknown>,
  secretOf: CheckSecretResolver,
) => Promise<ConfigCheckResult>;

export interface ConfigSpec<S extends AnyConfigSchema = AnyConfigSchema> {
  namespace: string;
  label: string;
  description?: string;
  schema: S;
  defaults: z.infer<S>;
  uiHints: Record<Extract<keyof z.infer<S>, string>, ConfigFieldUiHint>;
  /** 可选：连通性真检测（声明即在界面出「测试连接」按钮）。 */
  checkConnection?: ConfigChecker;
  /**
   * 可选：配置文件里写成空串时视为「文件没提供」的键（静默剔除、不锁设置页，与留空密钥同口径），
   * 用于「留空 = 未配置」的必填项（如 o5-adapter.backendWsUrl：模板留空 = 到设置页填）。
   */
  blankMeansUnset?: readonly string[];
}

/** 恒等 helper：只为拿到 S 的类型推断。 */
export function defineConfigSpec<S extends AnyConfigSchema>(spec: ConfigSpec<S>): ConfigSpec<S> {
  return spec;
}

// ─────────────────────────────────────────────────────────────
// 插件级 enabled 开关（消融说明 §四①：所有 namespace 自动获得）
// ─────────────────────────────────────────────────────────────

/** 插件级开关的标准字段名。 */
export const PLUGIN_ENABLED_KEY = 'enabled';

/** 缺省 uiHint（危险项如 bridge/G1 在各自 spec 里显式声明 enabled 以自定义警示文案）。 */
const DEFAULT_ENABLED_UI_HINT: ConfigFieldUiHint = {
  label: '启用',
  help: '插件级开关：关闭后能力方法返回「已停用」降级说明（服务不注销，数据与观测面保留），重新打开即恢复。',
  tier: 'common',
};

/**
 * 给 spec 自动补标准 enabled 字段（默认 true, tier common）。
 * spec 已自带 enabled（危险项自定义警示文案 / wire-ledger、developer 等既有开关）时原样返回。
 */
export function withEnabledField<S extends AnyConfigSchema>(spec: ConfigSpec<S>): ConfigSpec {
  if (PLUGIN_ENABLED_KEY in spec.schema.shape) return spec as unknown as ConfigSpec;
  return {
    ...spec,
    schema: spec.schema.extend({ [PLUGIN_ENABLED_KEY]: z.boolean() }),
    defaults: { ...(spec.defaults as Record<string, unknown>), [PLUGIN_ENABLED_KEY]: true },
    uiHints: { ...spec.uiHints, [PLUGIN_ENABLED_KEY]: DEFAULT_ENABLED_UI_HINT },
  } as unknown as ConfigSpec;
}

/**
 * 「已停用」降级结果（消融纪律：disabled 不是崩，是能力收缩 + 界面可见）。
 * 能力方法在插件 enabled=false 时返回它而不抛错；调用方（如大脑工具面）
 * 用 isDisabledResult 判别后把 notice 原样口播/展示。
 */
export interface DisabledResult {
  disabled: true;
  /** 配置 namespace（= 拓扑 moduleId 词表）。 */
  moduleId: string;
  /** 可直接展示的停用说明。 */
  notice: string;
}

export function isDisabledResult(value: unknown): value is DisabledResult {
  return typeof value === 'object' && value !== null && (value as { disabled?: unknown }).disabled === true;
}

/** zod 字段 → 通用表单字段类型（不认识的结构落 json 编辑器兜底）。 */
export function zodFieldKind(field: z.ZodTypeAny): { kind: ConfigFieldKind; enumOptions?: string[] } {
  const def = field._def as { typeName?: string; innerType?: z.ZodTypeAny; type?: z.ZodTypeAny; values?: string[] };
  switch (def.typeName) {
    case 'ZodDefault':
    case 'ZodOptional':
    case 'ZodNullable':
      return zodFieldKind(def.innerType as z.ZodTypeAny);
    case 'ZodString':
      return { kind: 'string' };
    case 'ZodNumber':
      return { kind: 'number' };
    case 'ZodBoolean':
      return { kind: 'boolean' };
    case 'ZodEnum':
      return { kind: 'enum', enumOptions: [...(def.values ?? [])] };
    case 'ZodArray': {
      const inner = zodFieldKind(def.type as z.ZodTypeAny);
      return inner.kind === 'string' ? { kind: 'string[]' } : { kind: 'json' };
    }
    default:
      return { kind: 'json' };
  }
}

/** 密钥脱敏保留首尾字符的最小原文长度（短于此只给 '***'，避免变相泄露）。 */
const SECRET_MASK_MIN_REVEAL_LENGTH = 9;

/** 密钥 → 脱敏形态（describe/registry/history 唯一出口，绝不回传原文）。 */
export function maskSecret(raw: unknown): SecretFieldValue {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return { set: false, masked: '' };
  if (text.length < SECRET_MASK_MIN_REVEAL_LENGTH) return { set: true, masked: '***' };
  return { set: true, masked: `${text.slice(0, 3)}***${text.slice(-3)}` };
}

/** 取值链里的一级：非空字符串（trim 后）才算提供，空串 / 非字符串一律视为未提供。 */
function nonEmptySecret(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * 密钥取值纪律（能页面配置的不进环境变量）：
 * 优先级 = 配置文件 > 配置中心(DB，设置页写入) > 环境变量 > 无，与普通配置项同口径（文件优先）；
 * 每一级空串都视为未提供（照模板留空的密钥不会遮住 DB / 环境变量里已有的值）。
 */
export function resolveSecret(
  service: ConfigService | undefined,
  namespace: string,
  key: string,
  /** 留空时回退的环境变量名；undefined = 这个键没有环境变量兜底（只认配置文件与设置页）。 */
  envVar: string | undefined,
): string | undefined {
  return (
    nonEmptySecret(service?.getFile(namespace, key)) ??
    nonEmptySecret(service?.getDb(namespace, key)) ??
    nonEmptySecret(envVar !== undefined ? process.env[envVar] : undefined)
  );
}

/** spec 内某字段是否密钥字段（uiHint.secret 语义）。 */
function isSecretField(spec: ConfigSpec, key: string): boolean {
  return spec.uiHints[key]?.secret === true;
}

/** 字段中文名（报错指路用；缺 uiHint 时回落键名）。 */
function fieldLabel(spec: Pick<ConfigSpec, 'uiHints'>, key: string): string {
  return (spec.uiHints as Record<string, ConfigFieldUiHint | undefined>)[key]?.label ?? key;
}

/**
 * 「由配置文件提供」的拒写报错（设置页 PUT / 工具管理三层开关等所有 GUI 写入口统一口径，HTTP 400）。
 * 例：「后台模型端点」由配置文件 /Users/me/.cpm-harness/config.json 的 brain.endpoint 提供（配置文件优先于设置页），请修改该文件后重启应用
 */
export function fileProvidedError(
  entries: Array<{ namespace: string; key: string; label: string; file: string | undefined }>,
): ConfigValidationError {
  // 按来源文件分组（'' = 路径未知，只说「配置文件」）
  const groups = new Map<string, Array<{ namespace: string; key: string; label: string }>>();
  for (const entry of entries) {
    const file = entry.file ?? '';
    groups.set(file, [...(groups.get(file) ?? []), entry]);
  }
  const clauses = [...groups.entries()].map(([file, items]) => {
    const labels = items.map((item) => `「${item.label}」`).join('');
    const keys = items.map((item) => `${item.namespace}.${item.key}`).join('、');
    return `${labels}由${file === '' ? '配置文件' : `配置文件 ${file}`} 的 ${keys} 提供`;
  });
  const target = groups.size > 1 ? '对应文件' : '该文件';
  return new ConfigValidationError(`${clauses.join('；')}（配置文件优先于设置页），请修改${target}后重启应用`);
}

/**
 * GUI 写入口前置检查：keys 里只要有配置文件提供的键就整体拒写（抛 fileProvidedError）。
 * 配置文件优先于设置页——写进 DB 也会被文件遮住，与其静默「保存成功却不生效」不如当场指路。
 */
export function assertNotFileProvided(
  service: ConfigService,
  spec: Pick<ConfigSpec, 'namespace' | 'uiHints'>,
  keys: string[],
): void {
  const owned = keys.filter((key) => service.hasFile(spec.namespace, key));
  if (owned.length === 0) return;
  throw fileProvidedError(
    owned.map((key) => ({
      namespace: spec.namespace,
      key,
      label: fieldLabel(spec, key),
      file: service.fileSourceOf(spec.namespace, key) ?? service.configFile,
    })),
  );
}

// ─────────────────────────────────────────────────────────────
// 已移除的配置项 / 取值（旧库、旧配置文件、旧脚本的兼容：忽略 + 一行日志，绝不崩、不锁界面）
// ─────────────────────────────────────────────────────────────

/** 已移除的配置项：旧库里的行在注册期清理；配置文件里写了按「已移除」忽略并告警；设置页 / API 写入静默忽略。 */
export interface RetiredConfigKey {
  namespace: string;
  key: string;
  /** 一句话原因（日志与 GET /config/source 的 dropped 原因）。 */
  reason: string;
  /**
   * 密钥类：清理时连 config_history 里的历史原文一并删除（键退出注册表后历史接口不再脱敏），
   * 日志也不回显取值。
   */
  secret?: boolean;
}

/** 已移除的取值：旧库里存着该值时删行、回到当前代码默认值；配置文件里写了则忽略并告警。 */
export interface RetiredConfigValue {
  namespace: string;
  key: string;
  value: unknown;
  reason: string;
  /** 只清理从未被改过的种子行（DB version=1 = 旧版代码默认值落的种子）；设置页 / API 写过的保留，配置文件不受影响。 */
  seedOnly?: boolean;
}

export const RETIRED_CONFIG_KEYS: readonly RetiredConfigKey[] = [
  { namespace: 'foreground-memory', key: 'endpoint', reason: '前台压缩复用 brain.endpoint' },
  { namespace: 'foreground-memory', key: 'model', reason: '前台压缩复用 brain.model' },
  { namespace: 'foreground-memory', key: 'apiKey', secret: true, reason: '前台压缩复用 brain.apiKey / BRAIN_API_KEY' },
  { namespace: 'foreground-memory', key: 'minChars', reason: '改为固定压缩周期，不按字符量提前触发' },
  { namespace: 'interaction', key: 'mode', reason: '「链路模式」已移除，会话一律走真实链路' },
  {
    namespace: 'brain-tools',
    key: 'serpSearchEnabled',
    reason: 'serp_search 工具已移除（依赖内部 MCP 网关），联网搜索统一用 web_search',
  },
  {
    namespace: 'brain-tools',
    key: 'serpApiKey',
    secret: true,
    reason: 'serp_search 工具已移除，其独立密钥随之作废',
  },
];

export const RETIRED_CONFIG_VALUES: readonly RetiredConfigValue[] = [
  { namespace: 'o5-adapter', key: 'dialect', value: 'strict-mock', reason: '该后端协议已移除，回到默认 semantic-v5' },
  { namespace: 'o5-adapter', key: 'dialect', value: 'semantic-v3', reason: '该后端协议已移除，回到默认 semantic-v5' },
  { namespace: 'o5-adapter', key: 'dialect', value: 'semantic-v4', reason: '该后端协议已移除，回到默认 semantic-v5' },
  { namespace: 'o5-adapter', key: 'dialect', value: 'realtime-plain', reason: '该后端协议已移除，回到默认 semantic-v5' },
  {
    namespace: 'o5-adapter',
    key: 'backendWsUrl',
    value: 'ws://localhost:9000/ws',
    seedOnly: true,
    reason: '旧版的开发占位默认端点，改为「未配置」',
  },
  {
    namespace: 'o5-adapter',
    key: 'voice',
    value: 'default',
    reason: '「音色」改为音色库选择：旧版的预留占位值 default 从没生效过，回到「跟随模型设置」',
  },
  {
    namespace: 'pet',
    key: 'enabled',
    value: false,
    seedOnly: true,
    reason: '桌宠恢复默认开启（0.2.8–0.2.23 临时默认关闭留下的种子行；用户自己关掉的保留）',
  },
  {
    namespace: 'interaction',
    key: 'proactiveProgress',
    value: 'off',
    seedOnly: true,
    reason: '主动进度改为默认开启（standalone，只在支持文本通道的会话真正发；旧版默认 off 留下的种子行，用户自己关掉的保留）',
  },
];

function retiredKeyOf(namespace: string, key: string): RetiredConfigKey | undefined {
  return RETIRED_CONFIG_KEYS.find((item) => item.namespace === namespace && item.key === key);
}

function retiredValueOf(
  namespace: string,
  key: string,
  value: unknown,
  layer: 'db-seed' | 'db' | 'file',
): RetiredConfigValue | undefined {
  return RETIRED_CONFIG_VALUES.find(
    (item) =>
      item.namespace === namespace &&
      item.key === key &&
      item.value === value &&
      (item.seedOnly !== true || layer === 'db-seed'),
  );
}

type ConfigWarn = (message: string) => void;

// eslint-disable-next-line no-console
const defaultConfigWarn: ConfigWarn = (message) => console.warn(message);

/** 日志里的旧值：密钥只说「有值」，绝不回显原文。 */
function retiredValueForLog(value: unknown, secret: boolean): string {
  if (!secret) return JSON.stringify(value);
  return typeof value === 'string' && value.trim() === '' ? '""' : '<密钥已隐去>';
}

/**
 * 注册期清理配置中心（DB）里的旧配置（ConfigurablePlugin 构造时、种子默认值之前调用）：
 * 已移除的键删行（密钥类连 config_history 历史原文一并清除）；存着已移除取值的键删行
 * （随后 seedDefaults 按当前默认值补种）。每清理一处打一行日志；任何异常吞掉——旧数据不能拦住启动，也不能锁住界面。
 */
export function retireLegacyConfig(namespace: string, service: ConfigService, warn: ConfigWarn = defaultConfigWarn): void {
  try {
    for (const item of RETIRED_CONFIG_KEYS) {
      if (item.namespace !== namespace) continue;
      const secret = item.secret === true;
      if (service.hasDb(namespace, item.key)) {
        const value = service.getDb(namespace, item.key);
        if (service.deleteDbKey(namespace, item.key)) {
          warn(`[config] 已忽略并清理旧配置 ${namespace}.${item.key}=${retiredValueForLog(value, secret)}：${item.reason}`);
        }
      }
      // 与当前行是否还在无关：只删过当前行的旧库，历史表里也可能还躺着原文
      if (secret) {
        const purged = service.purgeHistory(namespace, item.key);
        if (purged > 0) warn(`[config] 已清除已移除密钥 ${namespace}.${item.key} 的 ${purged} 条历史值`);
      }
    }
    for (const item of RETIRED_CONFIG_VALUES) {
      if (item.namespace !== namespace || !service.hasDb(namespace, item.key)) continue;
      const value = service.getDb(namespace, item.key);
      const layer = service.dbVersion(namespace, item.key) <= CONFIG_INITIAL_VERSION ? 'db-seed' : 'db';
      if (retiredValueOf(namespace, item.key, value, layer) === undefined) continue;
      if (service.deleteDbKey(namespace, item.key)) {
        warn(`[config] 已忽略并清理旧配置 ${namespace}.${item.key}=${JSON.stringify(value)}：${item.reason}`);
      }
    }
  } catch (error) {
    warn(`[config] 清理旧配置失败（已跳过，不影响启动）：${String(error instanceof Error ? error.message : error)}`);
  }
}

/** 校验失败时最多重试的轮数（每轮剔掉报错键后重新 parse，避免一键坏值连累整个 namespace）。 */
const FILE_LAYER_VALIDATE_PASSES = 4;

/**
 * 留空的敏感项视为「文件没提供」：注册表 secret 字段，或键名形似凭据的字符串字段
 * （如 interaction.amapJsApiKey）。导出模板把它们抹成 ""，照模板落盘不应遮住设置页 / 环境变量里的值。
 */
function isBlankSensitiveFileValue(spec: ConfigSpec, key: string, value: unknown): boolean {
  if (typeof value !== 'string' || value.trim() !== '') return false;
  return isSecretField(spec, key) || isSensitiveKeyName(key) || spec.blankMeansUnset?.includes(key) === true;
}

/**
 * 单文件配置层的注册期校验：按插件 spec 剔除未知键 / 锁定项 / zod 拒绝的值，
 * 剩余键才进生效链。返回被剔除的清单（调用方打日志；GET /config/source 也能查到）。
 * 留空的密钥 / 敏感项静默剔除（不告警、不进清单——模板里留空是正常形态），取值回落 DB / 环境变量。
 * 纪律：一条坏文件不能炸掉 ConfigurablePlugin.config 的 schema.parse，更不能拦住启动。
 */
export function validateFileLayer(
  spec: ConfigSpec,
  service: ConfigService,
): Array<{ key: string; reason: string }> {
  const fileValues = service.fileValues(spec.namespace);
  const keys = Object.keys(fileValues);
  if (keys.length === 0) return [];
  const dropped: Array<{ key: string; reason: string }> = [];
  const blank: Array<{ key: string; reason: string }> = [];
  const remaining: Record<string, unknown> = {};
  for (const key of keys) {
    const retiredKey = retiredKeyOf(spec.namespace, key);
    const retiredValue = retiredValueOf(spec.namespace, key, fileValues[key], 'file');
    if (retiredKey !== undefined) {
      dropped.push({ key, reason: `已移除的配置项（${retiredKey.reason}），可从配置文件删除` });
    } else if (retiredValue !== undefined) {
      // 原因里不回显取值本身（会进设置页的「被忽略的键」提示）：键名已足够定位
      dropped.push({ key, reason: `已移除的取值（${retiredValue.reason}），可从配置文件删除` });
    } else if (!(key in spec.schema.shape)) {
      dropped.push({ key, reason: '未知键（该配置面没有此字段）' });
    } else if (spec.uiHints[key]?.tier === 'locked') {
      dropped.push({ key, reason: `锁定项不可由文件覆盖（${spec.uiHints[key]?.lockReason ?? '只读'}）` });
    } else if (isBlankSensitiveFileValue(spec, key, fileValues[key])) {
      blank.push({ key, reason: '留空的密钥（沿用设置页 / 环境变量）' });
    } else {
      remaining[key] = fileValues[key];
    }
  }
  if (blank.length > 0) service.dropFileKeys(spec.namespace, blank, false);
  const defaults = spec.defaults as Record<string, unknown>;
  for (let pass = 0; pass < FILE_LAYER_VALIDATE_PASSES && Object.keys(remaining).length > 0; pass++) {
    const parsed = spec.schema.safeParse({ ...defaults, ...remaining });
    if (parsed.success) break;
    let removedAny = false;
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? '');
      if (key in remaining) {
        dropped.push({ key, reason: `校验失败：${issue.path.join('.')} ${issue.message}` });
        delete remaining[key];
        removedAny = true;
      }
    }
    if (!removedAny) break; // 报错不归属于文件键（默认值本身有问题）：不再无谓循环
  }
  if (dropped.length > 0) service.dropFileKeys(spec.namespace, dropped);
  return dropped;
}

export class ConfigRegistry {
  private readonly specs = new Map<string, ConfigSpec>();
  /** 绑定的配置中心：绑定后每个注册进来的配置面都先过一遍文件层校验。 */
  private fileLayer: ConfigService | undefined;
  private readonly fileLayerChecked = new Set<string>();

  /**
   * 绑定配置中心（ConfigurablePlugin 构造时自动调用，幂等）：此后 register 即校验文件层；
   * 绑定前已直挂 register 的配置面（executor / tool-registry 行为开关等）在此补校验——
   * 文件优先于 DB，文件里的坏值不能绕过 zod 直接进生效链。
   */
  bindFileLayer(service: ConfigService): void {
    if (this.fileLayer === service) return;
    this.fileLayer = service;
    for (const spec of this.specs.values()) this.checkFileLayer(spec);
  }

  register<S extends AnyConfigSchema>(spec: ConfigSpec<S>): void {
    if (this.specs.has(spec.namespace)) {
      throw new Error(`config namespace already registered: ${spec.namespace}`);
    }
    this.specs.set(spec.namespace, spec as unknown as ConfigSpec);
    this.checkFileLayer(spec as unknown as ConfigSpec);
  }

  private checkFileLayer(spec: ConfigSpec): void {
    if (this.fileLayer === undefined || this.fileLayerChecked.has(spec.namespace)) return;
    this.fileLayerChecked.add(spec.namespace);
    for (const { key, reason } of validateFileLayer(spec, this.fileLayer)) {
      // eslint-disable-next-line no-console
      console.warn(`[config-file] 忽略 ${spec.namespace}.${key}：${reason}`);
    }
  }

  get(namespace: string): ConfigSpec | undefined {
    return this.specs.get(namespace);
  }

  list(): ConfigSpec[] {
    return [...this.specs.values()];
  }

  /** 单 namespace 描述（schema-as-JSON + uiHints + 当前值 + 版本）。 */
  describe(namespace: string, service: ConfigService): ConfigNamespaceDescriptor | undefined {
    const spec = this.specs.get(namespace);
    if (!spec) return undefined;
    const defaults = spec.defaults as Record<string, unknown>;
    const fields: ConfigFieldDescriptor[] = Object.entries(spec.schema.shape).map(([key, field]) => {
      const secret = isSecretField(spec, key);
      const { kind, enumOptions } = secret
        ? { kind: 'secret' as const, enumOptions: undefined }
        : zodFieldKind(field as z.ZodTypeAny);
      const rawValue = service.get(spec.namespace, key, defaults[key]);
      // 来源 = 取值优先级：配置文件 > 配置中心(DB) > 代码默认值
      const fromFile = service.hasFile(spec.namespace, key);
      const source: ConfigValueSource = fromFile ? 'file' : service.hasDb(spec.namespace, key) ? 'db' : 'default';
      const sourceFile = fromFile ? service.fileSourceOf(spec.namespace, key) : undefined;
      return {
        key,
        kind,
        ...(enumOptions !== undefined ? { enumOptions } : {}),
        // 脱敏红线：secret 字段的 describe/registry 输出只有 {set, masked}，绝不回传原文
        defaultValue: secret ? maskSecret(defaults[key]) : defaults[key],
        value: secret ? maskSecret(rawValue) : rawValue,
        source,
        ...(sourceFile !== undefined ? { sourceFile } : {}),
        uiHint: spec.uiHints[key] ?? { label: key, tier: 'advanced' },
      };
    });
    return {
      namespace: spec.namespace,
      label: spec.label,
      ...(spec.description !== undefined ? { description: spec.description } : {}),
      checkable: spec.checkConnection !== undefined,
      // 配置文件层提供了该 namespace 的值 → 这些键优先于设置页且在设置页只读（逐字段见 source/sourceFile）
      ...(service.fileNamespaces().includes(spec.namespace) ? { fileOverrides: true } : {}),
      version: service.namespaceVersion(spec.namespace),
      fields,
    };
  }

  describeAll(service: ConfigService): ConfigNamespaceDescriptor[] {
    return [...this.specs.keys()]
      .map((namespace) => this.describe(namespace, service))
      .filter((item): item is ConfigNamespaceDescriptor => item !== undefined);
  }
}

/**
 * 各插件继承的配置基类：构造时注册 spec + 种子默认值（首次运行落库），
 * `this.config` 恒为当前生效配置（变更即失效缓存 → 热生效）。
 *
 * 插件级开关：注册前经 withEnabledField 自动补标准 `enabled` 字段
 * （默认 true, tier common）——所有 namespace 自动获得；各插件在能力入口
 * 检查 `this.enabled`，停用时返回 `this.disabledResult()`（不注销服务）。
 */
export abstract class ConfigurablePlugin<S extends AnyConfigSchema> {
  private cachedConfig: z.infer<S> | undefined;
  /** 实际注册/解析用的 spec（= configSpec 自动补 enabled 字段后）。 */
  private readonly effectiveSpec: ConfigSpec;

  protected constructor(protected readonly ctx: Context, readonly configSpec: ConfigSpec<S>) {
    this.effectiveSpec = withEnabledField(configSpec);
    // 注册即按本 spec 校验文件层（剔未知键 / 锁定项 / 非法值 / 留空密钥，见 bindFileLayer），再种子默认值——
    // 被剔掉的键此时会正常落库种子，生效链里绝不出现坏值
    ctx.configRegistry.bindFileLayer(ctx.configCenter);
    ctx.configRegistry.register(this.effectiveSpec);
    // 旧库兼容：已移除的键 / 取值先清掉（打一行日志），再按当前默认值补种——旧值绝不进生效链
    retireLegacyConfig(this.effectiveSpec.namespace, ctx.configCenter);
    // 库里还是旧版默认原文的提示词跟上当前默认（每次启动都跑、幂等；用户改过的 / 文件提供的不动，见 prompt-defaults.ts）
    convergePromptDefaults(this.effectiveSpec.namespace, this.effectiveSpec.defaults as Record<string, unknown>, ctx.configCenter);
    ctx.configCenter.seedDefaults(this.effectiveSpec.namespace, this.effectiveSpec.defaults as Record<string, unknown>);
    const unsubscribe = ctx.configCenter.subscribe((namespace) => {
      if (namespace !== configSpec.namespace) return;
      this.cachedConfig = undefined;
      this.onConfigChanged();
    });
    ctx.on('dispose', unsubscribe);
  }

  /** 当前生效配置（默认值 < DB 值 < 配置文件值，经 zod 校验；含自动补的 enabled）。 */
  get config(): z.infer<S> {
    if (this.cachedConfig === undefined) {
      this.cachedConfig = this.effectiveSpec.schema.parse({
        ...(this.effectiveSpec.defaults as Record<string, unknown>),
        ...this.ctx.configCenter.getNamespace(this.effectiveSpec.namespace),
      }) as z.infer<S>;
    }
    return this.cachedConfig;
  }

  /** 插件级开关当前值（标准字段 enabled，热生效）。 */
  get enabled(): boolean {
    return (this.config as Record<string, unknown>)[PLUGIN_ENABLED_KEY] !== false;
  }

  /** 「已停用」降级说明（能力入口在 !enabled 时返回，措辞统一）。 */
  protected disabledNotice(): string {
    return `「${this.configSpec.label}」已停用（${this.configSpec.namespace}.${PLUGIN_ENABLED_KEY}=false，可在配置页重新启用）`;
  }

  /** 「已停用」降级结果（见 DisabledResult）。 */
  protected disabledResult(): DisabledResult {
    return { disabled: true, moduleId: this.configSpec.namespace, notice: this.disabledNotice() };
  }

  /** 子类可覆写：配置变更钩子（热生效副作用，如重建内部状态机）。 */
  protected onConfigChanged(): void {}
}

/** admin-server 配置网关：枚举 / 校验写入 / 历史，全部经 ConfigRegistry + ConfigService。 */
export function createConfigGateway(registry: ConfigRegistry, service: ConfigService): ConfigGateway {
  const requireSpec = (namespace: string): ConfigSpec => {
    const spec = registry.get(namespace);
    if (!spec) throw new ConfigNamespaceNotFoundError(namespace);
    return spec;
  };
  return {
    describeAll: () => registry.describeAll(service),
    describe: (namespace) => registry.describe(namespace, service),
    source: () => ({
      priority: 'file-first' as const,
      ...(service.configFile !== undefined ? { configFile: service.configFile } : {}),
      fileLoaded: service.fileLoaded,
      loadedFiles: [...service.loadedConfigFiles],
      includeErrors: [...service.configIncludeErrors],
      fileNamespaces: service.fileNamespaces(),
      dropped: [...service.droppedFileKeys],
    }),
    history: (namespace) => {
      const spec = requireSpec(namespace);
      // 脱敏红线同 describe：secret 字段历史值只回 {set, masked}
      return service.history(namespace).map((entry) =>
        isSecretField(spec, entry.key) ? { ...entry, value: maskSecret(entry.value) } : entry,
      );
    },
    update: (namespace, rawValues) => {
      const spec = requireSpec(namespace);
      // 已移除的配置项（旧脚本 / 旧页面还在写）：忽略并打一行日志，其余键照常写入
      const values: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(rawValues)) {
        const retired = retiredKeyOf(namespace, key);
        if (retired !== undefined) {
          defaultConfigWarn(`[config] 忽略写入已移除的配置项 ${namespace}.${key}：${retired.reason}`);
          continue;
        }
        values[key] = value;
      }
      // secret 字段允许直接写入原文（本地单机库）；空字符串 = 清除，取值回退环境变量
      for (const key of Object.keys(values)) {
        if (!(key in spec.schema.shape)) {
          throw new ConfigValidationError(`unknown config key: ${namespace}.${key}`);
        }
        const hint = spec.uiHints[key];
        if (hint?.tier === 'locked') {
          throw new ConfigValidationError(
            `config key locked: ${namespace}.${key}（${hint.lockReason ?? '只读'}）`,
          );
        }
      }
      // 配置文件优先于设置页：文件提供的键写进 DB 也不生效，整体拒写并指路改文件
      assertNotFileProvided(service, spec, Object.keys(values));
      const merged = {
        ...(spec.defaults as Record<string, unknown>),
        ...service.getNamespace(namespace),
        ...values,
      };
      const parsed = spec.schema.safeParse(merged);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ');
        throw new ConfigValidationError(`config validation failed: ${detail}`);
      }
      const output = parsed.data as Record<string, unknown>;
      const toWrite = Object.fromEntries(Object.keys(values).map((key) => [key, output[key]]));
      const version = service.setMany(namespace, toWrite);
      return { namespace, version };
    },
    check: async (namespace, draftValues = {}) => {
      const spec = requireSpec(namespace);
      if (!spec.checkConnection) {
        throw new ConfigValidationError(`该配置面未提供连通性检测：${namespace}`);
      }
      for (const key of Object.keys(draftValues)) {
        if (!(key in spec.schema.shape)) {
          throw new ConfigValidationError(`unknown config key: ${namespace}.${key}`);
        }
      }
      const merged = {
        ...(spec.defaults as Record<string, unknown>),
        ...service.getNamespace(namespace),
        ...draftValues,
      };
      const parsed = spec.schema.safeParse(merged);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; ');
        throw new ConfigValidationError(`config validation failed: ${detail}`);
      }
      // 密钥解析：草稿明文（表单里刚输入、未保存）> 配置文件 > 配置中心 > 环境变量
      const secretOf: CheckSecretResolver = (key, envVar) => {
        const draft = draftValues[key];
        if (typeof draft === 'string' && draft.trim() !== '') return draft.trim();
        return resolveSecret(service, namespace, key, envVar);
      };
      const started = Date.now();
      try {
        return await Promise.race([
          spec.checkConnection(parsed.data as Record<string, unknown>, secretOf),
          new Promise<ConfigCheckResult>((_, reject) =>
            setTimeout(() => reject(new Error('检测超时（20s）')), CHECK_TIMEOUT_MS),
          ),
        ]);
      } catch (error) {
        return {
          ok: false,
          latencyMs: Date.now() - started,
          detail: `检测执行异常：${String(error instanceof Error ? error.message : error)}`,
          checkedAt: Date.now(),
        };
      }
    },
    exportConfig: () => exportEffectiveConfig(registry, service),
  };
}

/** seedDefaults 落种子的版本号（constants.CONFIG_INITIAL_VERSION）：高于它才算被设置页 / API 写过。 */
const CONFIG_SEED_VERSION = CONFIG_INITIAL_VERSION;

/** 注册表 → 导出视图（锁定项标 locked；默认值取 spec 原值——secret 默认值是代码常量，不是用户密钥）。 */
function exportNamespaceSpecs(registry: ConfigRegistry): ConfigExportNamespaceSpec[] {
  return registry.list().map((spec) => {
    const defaults = spec.defaults as Record<string, unknown>;
    return {
      namespace: spec.namespace,
      fields: Object.keys(spec.schema.shape).map((key) => ({
        key,
        defaultValue: defaults[key],
        ...(spec.uiHints[key]?.tier === 'locked' ? { locked: true } : {}),
      })),
    };
  });
}

/**
 * 当前生效配置的脱敏导出（GET /api/v1/config/export）：只含用户真正改过的键——配置文件提供的，
 * 或设置页 / API 写过（DB version>1；seedDefaults 落的种子是 version=1，陈旧种子值不算）——
 * 且当前值 ≠ 代码默认值；锁定项与未注册键不出；永远脱敏，HTTP 出口没有带密钥的选项。
 */
function exportEffectiveConfig(registry: ConfigRegistry, service: ConfigService): ConfigExportResult {
  const tree = buildConfigExportTree(exportNamespaceSpecs(registry), (namespace, key) => ({
    value: service.get<unknown>(namespace, key, undefined),
    changed: service.hasFile(namespace, key) || service.dbVersion(namespace, key) > CONFIG_SEED_VERSION,
  }));
  const secretKeys = registry.list().flatMap((spec) =>
    Object.keys(spec.schema.shape)
      .filter((key) => isSecretField(spec, key))
      .map((key) => `${spec.namespace}.${key}`),
  );
  const { tree: redacted, redactions, warnings } = redactConfigTree(tree, { secretKeys });
  return {
    document: buildConfigExportDocument(redacted, { redactions, warnings }),
    redactions,
    warnings,
  };
}

/** 连通性检测整体超时（各检测器内部自设更小超时）。 */
const CHECK_TIMEOUT_MS = 20_000;
