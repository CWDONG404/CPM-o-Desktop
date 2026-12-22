/**
 * ConfigService —— SQLite 落盘的配置中心读写层（architecture.md §10.5）。
 *
 * - configs(namespace, key, value_json, version, updated_at)：当前值，set 即版本 +1；
 * - config_history(id, namespace, key, value_json, version, changed_at)：每次变更留痕；
 * - 内存缓存全量常驻（配置表极小），get 零 IO；
 * - subscribe：变更通知（热生效入口，config-center 插件之上各插件失效自身缓存）。
 *
 * 配置文件层（架构：设置中的每一项都能作为配置项从固定文件读取；「有配置文件就优先走配置」）：
 * - fileBase：启动时从根配置文件及其 $include 载入的 {namespace:{key:value}}，作为最高优先级的一层；
 * - 取值优先级 = 配置文件（仅文件里实际写了的键）> 配置中心(DB，设置页写入) > 代码默认值；
 *   文件没写的键照旧由设置页管理；文件写了的键在设置页只读（网关拒写，见 configurable.ts）；
 * - 文件里的值不参与 DB 写入/版本历史（不污染配置中心），只在启动时读取一次（改文件需重启）；
 * - fileSources 记录每个 namespace.key 的最终值来自哪一个具体文件（根文件或某个 $include）；
 * - 密钥取值链（resolveSecret）= 配置文件 > 配置中心 > 环境变量（每级空串视为未提供）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type { ConfigHistoryEntry, ConfigIncludeError } from '@cpmo/protocol';
import { CONFIG_INITIAL_VERSION } from '../constants';

export type ConfigChangeListener = (namespace: string, key: string, value: unknown) => void;

/** 根配置文件的默认路径（可用 CPM_CONFIG_FILE 覆盖）。 */
export const DEFAULT_CONFIG_FILE = path.join(os.homedir(), '.cpm-harness', 'config.json');
/** 根配置文件路径的环境变量名。 */
export const ENV_CONFIG_FILE = 'CPM_CONFIG_FILE';

interface ConfigRow {
  namespace: string;
  key: string;
  value_json: string;
  version: number;
}

interface HistoryRow {
  id: number;
  namespace: string;
  key: string;
  value_json: string;
  version: number;
  changed_at: number;
}

type ConfigLayer = Record<string, Record<string, unknown>>;
/** namespace → key → 提供该键最终值的配置文件（绝对路径）。 */
type ConfigSourceMap = Record<string, Record<string, string>>;

/** 一棵（子）配置文件树合并后的值与逐键来源。 */
interface ConfigLayerWithSources {
  values: ConfigLayer;
  sources: ConfigSourceMap;
}

interface ConfigFileLoadResult extends ConfigLayerWithSources {
  rootLoaded: boolean;
  loadedFiles: string[];
  includeErrors: ConfigIncludeError[];
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** namespace 级浅合并：同 namespace 的后文件只覆盖其明确提供的 key（来源随值一起覆盖）。 */
function mergeConfigLayer(target: ConfigLayerWithSources, source: ConfigLayerWithSources): void {
  for (const [namespace, values] of Object.entries(source.values)) {
    target.values[namespace] = { ...(target.values[namespace] ?? {}), ...values };
    target.sources[namespace] = { ...(target.sources[namespace] ?? {}), ...(source.sources[namespace] ?? {}) };
  }
}

/**
 * 从根配置文件递归读取 $include：
 * - 路径相对声明它的文件解析；include 按顺序覆盖，当前文件最后覆盖全部 include；
 * - 缺失、损坏、非法声明、循环引用均跳过并进入诊断，不阻断启动；
 * - activeFiles 只检测当前递归链，允许同一公共文件被不同分支正常复用；
 * - 根上值不是 JSON 对象的键（如 "$comment" 字符串、"$redacted" 数组）一律静默忽略，可放说明文字；
 * - 逐键记录来源文件：谁提供了最终值（后覆盖者）就记谁。
 */
function loadConfigFileTree(file: string | undefined): ConfigFileLoadResult {
  const result: ConfigFileLoadResult = {
    values: {},
    sources: {},
    rootLoaded: false,
    loadedFiles: [],
    includeErrors: [],
  };
  if (file === undefined) return result;

  const rootFile = path.resolve(file);
  const activeFiles = new Set<string>();

  const recordError = (target: string, includedFrom: string, reason: string): void => {
    result.includeErrors.push({ path: target, includedFrom, reason });
  };

  const empty = (): ConfigLayerWithSources => ({ values: {}, sources: {} });

  const visit = (currentFile: string, includedFrom?: string): ConfigLayerWithSources => {
    const resolvedFile = path.resolve(currentFile);
    if (activeFiles.has(resolvedFile)) {
      recordError(resolvedFile, includedFrom ?? resolvedFile, '检测到循环引用');
      return empty();
    }

    let parsed: unknown;
    try {
      if (!fs.existsSync(resolvedFile)) {
        if (includedFrom !== undefined) recordError(resolvedFile, includedFrom, '文件不存在');
        return empty();
      }
      parsed = JSON.parse(fs.readFileSync(resolvedFile, 'utf8')) as unknown;
      if (!isJsonObject(parsed)) {
        if (includedFrom !== undefined) recordError(resolvedFile, includedFrom, '文件根节点必须是 JSON 对象');
        return empty();
      }
    } catch (error) {
      if (includedFrom !== undefined) {
        recordError(resolvedFile, includedFrom, `读取或解析失败：${error instanceof Error ? error.message : String(error)}`);
      }
      return empty();
    }

    if (resolvedFile === rootFile) result.rootLoaded = true;
    if (!result.loadedFiles.includes(resolvedFile)) result.loadedFiles.push(resolvedFile);
    activeFiles.add(resolvedFile);

    const merged = empty();
    const includes = parsed.$include;
    if (includes !== undefined) {
      if (!Array.isArray(includes)) {
        recordError(resolvedFile, resolvedFile, '$include 必须是字符串数组');
      } else {
        for (const [index, include] of includes.entries()) {
          if (typeof include !== 'string' || include.trim() === '') {
            recordError(resolvedFile, resolvedFile, `$include[${index}] 必须是非空字符串`);
            continue;
          }
          const includePath = include.trim();
          const includeFile = path.isAbsolute(includePath)
            ? path.normalize(includePath)
            : path.resolve(path.dirname(resolvedFile), includePath);
          mergeConfigLayer(merged, visit(includeFile, resolvedFile));
        }
      }
    }

    const local = empty();
    for (const [namespace, value] of Object.entries(parsed)) {
      // 根上非对象值（"$comment" 说明串、"$redacted" 清单等）不是 namespace：静默忽略
      if (namespace === '$include' || !isJsonObject(value)) continue;
      local.values[namespace] = { ...value };
      local.sources[namespace] = Object.fromEntries(Object.keys(value).map((key) => [key, resolvedFile]));
    }
    mergeConfigLayer(merged, local);
    activeFiles.delete(resolvedFile);
    return merged;
  };

  const tree = visit(rootFile);
  result.values = tree.values;
  result.sources = tree.sources;
  return result;
}

/**
 * 从配置文件路径读出 {namespace:{key:value}}。
 * 保留原有导出契约；$include、文件缺失或损坏的诊断由 ConfigService 暴露。
 */
export function loadConfigFile(file: string | undefined): ConfigLayer {
  return loadConfigFileTree(file).values;
}

export class ConfigService {
  /** 缓存：namespace → (key → value)。 */
  private readonly cache = new Map<string, Map<string, unknown>>();
  private readonly versions = new Map<string, Map<string, number>>();
  private readonly listeners: ConfigChangeListener[] = [];
  /** 配置文件层（优先级最高；不参与写入/版本历史）。 */
  private readonly fileBase: ConfigLayer;
  /** 配置文件层逐键来源（namespace → key → 具体文件）。 */
  private readonly fileSources: ConfigSourceMap;
  /** 根配置文件路径（诊断/写端口用）。 */
  readonly configFile: string | undefined;
  private readonly fileLoadedFlag: boolean;
  /** 成功解析的根文件和 include 文件（绝对路径、去重）。 */
  readonly loadedConfigFiles: string[];
  /** 被跳过的 include（缺失/损坏/非法声明/循环引用）。 */
  readonly configIncludeErrors: ConfigIncludeError[];

  constructor(private readonly db: Database.Database, configFile?: string) {
    this.configFile = configFile;
    const loaded = loadConfigFileTree(configFile);
    this.fileLoadedFlag = loaded.rootLoaded;
    this.fileBase = loaded.values;
    this.fileSources = loaded.sources;
    this.loadedConfigFiles = loaded.loadedFiles;
    this.configIncludeErrors = loaded.includeErrors;
    for (const error of this.configIncludeErrors) {
      console.warn(`[config-file] 忽略引用 ${error.path}（来自 ${error.includedFrom}）：${error.reason}`);
    }
    this.loadAll();
  }

  private loadAll(): void {
    const rows = this.db
      .prepare('SELECT namespace, key, value_json, version FROM configs')
      .all() as ConfigRow[];
    for (const row of rows) {
      this.cacheSet(row.namespace, row.key, JSON.parse(row.value_json) as unknown, row.version);
    }
  }

  private cacheSet(namespace: string, key: string, value: unknown, version: number): void {
    let values = this.cache.get(namespace);
    if (!values) {
      values = new Map();
      this.cache.set(namespace, values);
    }
    values.set(key, value);
    let vers = this.versions.get(namespace);
    if (!vers) {
      vers = new Map();
      this.versions.set(namespace, vers);
    }
    vers.set(key, version);
  }

  /**
   * 取生效值：配置文件写了该键就用文件值；否则取 DB（配置中心，设置页写入）已有值；
   * 都没有则用 fallback（代码默认值）。
   */
  get<T>(namespace: string, key: string, fallback: T): T {
    const fileValues = this.fileBase[namespace];
    if (fileValues !== undefined && hasOwn(fileValues, key)) return fileValues[key] as T;
    const values = this.cache.get(namespace);
    if (values?.has(key)) return values.get(key) as T;
    return fallback;
  }

  /** 仅读配置中心（DB）层；未落库返回 undefined（密钥取值链的第二级：文件 > DB > 环境变量）。 */
  getDb(namespace: string, key: string): unknown {
    return this.cache.get(namespace)?.get(key);
  }

  /** 仅读配置文件层；文件没写返回 undefined（密钥取值链的第一级）。 */
  getFile(namespace: string, key: string): unknown {
    const fileValues = this.fileBase[namespace];
    return fileValues !== undefined && hasOwn(fileValues, key) ? fileValues[key] : undefined;
  }

  /** 配置中心（DB）是否已有该键（区分 db / file / default 来源）。 */
  hasDb(namespace: string, key: string): boolean {
    return this.cache.get(namespace)?.has(key) === true;
  }

  /** 配置文件层是否提供了该键（提供即优先于 DB，设置页对它只读）。 */
  hasFile(namespace: string, key: string): boolean {
    const fileValues = this.fileBase[namespace];
    return fileValues !== undefined && hasOwn(fileValues, key);
  }

  /** 提供该键最终值的具体配置文件（根文件或某个 $include，绝对路径）；文件没写返回 undefined。 */
  fileSourceOf(namespace: string, key: string): string | undefined {
    if (!this.hasFile(namespace, key)) return undefined;
    return this.fileSources[namespace]?.[key] ?? (this.configFile !== undefined ? path.resolve(this.configFile) : undefined);
  }

  /** 配置文件层某 namespace 的全部键值（浅拷贝；无则空对象）。 */
  fileValues(namespace: string): Record<string, unknown> {
    return { ...(this.fileBase[namespace] ?? {}) };
  }

  /** 配置文件层的 namespace 集合（供 GUI 展示「从配置文件读取」的来源）。 */
  fileNamespaces(): string[] {
    return Object.keys(this.fileBase);
  }

  /** 根配置文件是否存在且成功解析出对象（诊断用）。 */
  get fileLoaded(): boolean {
    return this.fileLoadedFlag;
  }

  /** 启动时被丢弃的文件键（未知键 / 校验失败 / 锁定项），供 GET /config/source 指路。 */
  readonly droppedFileKeys: Array<{ namespace: string; key: string; reason: string }> = [];

  /**
   * 从单文件层剔除若干键（插件注册时按 zod schema 校验：未知键 / 非法值 / 锁定项一律不进生效链，
   * 否则 ConfigurablePlugin.config 的 schema.parse 会被一条坏文件炸掉）。
   * record=false：静默剔除、不进 droppedFileKeys（如模板里留空的密钥——正常形态，不必指路修文件）。
   */
  dropFileKeys(namespace: string, entries: Array<{ key: string; reason: string }>, record = true): void {
    const values = this.fileBase[namespace];
    if (!values) return;
    const sources = this.fileSources[namespace];
    for (const { key, reason } of entries) {
      if (!hasOwn(values, key)) continue;
      delete values[key];
      if (sources !== undefined) delete sources[key];
      if (record) this.droppedFileKeys.push({ namespace, key, reason });
    }
    if (Object.keys(values).length === 0) {
      delete this.fileBase[namespace];
      delete this.fileSources[namespace];
    }
  }

  /**
   * namespace 当前全部键值（浅拷贝，堆叠：配置文件覆盖 DB）。
   * 注意：`ConfigurablePlugin.config` 再按「defaults + 此结果」合并，代码默认值垫底。
   */
  getNamespace(namespace: string): Record<string, unknown> {
    const fileValues = this.fileBase[namespace] ?? {};
    const values = this.cache.get(namespace);
    return values ? { ...Object.fromEntries(values), ...fileValues } : { ...fileValues };
  }

  /**
   * 单键在配置中心（DB）的版本：0 = 没有行；1 = 仅 seedDefaults 落的种子（从未被 set/update 写过）；
   * >1 = 设置页 / API 显式写过（与 v22 迁移「version > 1 代表用户改过」同口径）。只读，导出筛选用。
   */
  dbVersion(namespace: string, key: string): number {
    return this.versions.get(namespace)?.get(key) ?? 0;
  }

  /** namespace 版本 = 各 key 版本最大值（0 表示尚无写入）。 */
  namespaceVersion(namespace: string): number {
    const vers = this.versions.get(namespace);
    if (!vers || vers.size === 0) return 0;
    return Math.max(...vers.values());
  }

  /** 写入单键：版本 +1、写 history、更新缓存并广播变更。返回该键新版本。 */
  set(namespace: string, key: string, value: unknown): number {
    const version = this.writeInTransaction(namespace, key, value);
    this.notify(namespace, key, value);
    return version;
  }

  /** 批量写入（单事务），返回 namespace 新版本。 */
  setMany(namespace: string, values: Record<string, unknown>): number {
    const entries = Object.entries(values);
    this.db.transaction(() => {
      for (const [key, value] of entries) this.writeRow(namespace, key, value);
    })();
    for (const [key, value] of entries) this.notify(namespace, key, value);
    return this.namespaceVersion(namespace);
  }

  /**
   * 迁移写入（插件注册期把「从没改过的种子值」换成新默认值用；与 sqlite v28 迁移同口径）：
   * 旧值若还不在历史里（seedDefaults 落的种子从不写历史），先按原版本号补记一条旧值，再写新值（版本 +1、记历史、广播）——
   * 设置页「历史」里两条都看得到，想退回旧值在设置页改回去即可。单事务。返回新版本号。
   */
  migrateValue(namespace: string, key: string, value: unknown): number {
    let version = 0;
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT value_json, version, updated_at FROM configs WHERE namespace = ? AND key = ?').get(namespace, key) as
        | { value_json: string; version: number; updated_at: number }
        | undefined;
      if (row !== undefined) {
        const kept = this.db
          .prepare('SELECT 1 FROM config_history WHERE namespace = ? AND key = ? AND version = ? AND value_json = ?')
          .get(namespace, key, row.version, row.value_json);
        if (kept === undefined) {
          this.db
            .prepare('INSERT INTO config_history (namespace, key, value_json, version, changed_at) VALUES (?, ?, ?, ?, ?)')
            .run(namespace, key, row.value_json, row.version, Math.min(row.updated_at, Date.now()));
        }
      }
      version = this.writeRow(namespace, key, value);
    })();
    this.notify(namespace, key, value);
    return version;
  }

  /**
   * 种子默认值：仅补缺失键（首次运行落库），不覆盖已有值、不广播。
   * 配置文件层提供的 key 跳过种子（文件优先于 DB，种进去也只是一行永远被遮住的默认值；
   * 日后从文件删掉该键，下次启动再按缺失键补种）。
   */
  seedDefaults(namespace: string, defaults: Record<string, unknown>): void {
    const existing = this.cache.get(namespace);
    const missing = Object.entries(defaults).filter(([key]) => {
      if (existing?.has(key)) return false;
      if (this.hasFile(namespace, key)) return false; // 文件层提供，不落库种子
      return true;
    });
    if (missing.length === 0) return;
    const now = Date.now();
    this.db.transaction(() => {
      for (const [key, value] of missing) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO configs (namespace, key, value_json, version, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run(namespace, key, JSON.stringify(value), CONFIG_INITIAL_VERSION, now);
        this.cacheSet(namespace, key, value, CONFIG_INITIAL_VERSION);
      }
    })();
  }

  /**
   * 删除配置中心（DB）里的一行（已移除的配置项 / 已移除的取值清理用，见 configurable.ts retireLegacyConfig）。
   * 历史表留痕不动；不广播（调用发生在插件注册期，缓存尚未建立）。返回是否真删了一行。
   */
  deleteDbKey(namespace: string, key: string): boolean {
    if (!this.hasDb(namespace, key)) return false;
    this.db.prepare('DELETE FROM configs WHERE namespace = ? AND key = ?').run(namespace, key);
    this.cache.get(namespace)?.delete(key);
    this.versions.get(namespace)?.delete(key);
    return true;
  }

  /**
   * 清除某键在 config_history 的全部历史行（已移除的密钥清理用，见 configurable.ts retireLegacyConfig）：
   * 历史表存的是每次写入的原文，配置项退出注册表后历史接口也不再按密钥脱敏，删掉当前行不够。
   * 不动 configs 当前行、不广播。返回删除的行数。
   */
  purgeHistory(namespace: string, key: string): number {
    return this.db.prepare('DELETE FROM config_history WHERE namespace = ? AND key = ?').run(namespace, key).changes;
  }

  /** 热生效订阅：任何键变更时回调（各插件据此失效自身配置缓存）。 */
  subscribe(listener: ConfigChangeListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** namespace 变更历史（新→旧）。 */
  history(namespace: string): ConfigHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT id, namespace, key, value_json, version, changed_at
         FROM config_history WHERE namespace = ? ORDER BY id DESC`,
      )
      .all(namespace) as HistoryRow[];
    return rows.map((row) => ({
      id: row.id,
      namespace: row.namespace,
      key: row.key,
      value: JSON.parse(row.value_json) as unknown,
      version: row.version,
      changedAt: row.changed_at,
    }));
  }

  private writeInTransaction(namespace: string, key: string, value: unknown): number {
    let version = 0;
    this.db.transaction(() => {
      version = this.writeRow(namespace, key, value);
    })();
    return version;
  }

  /** 必须在事务内调用。 */
  private writeRow(namespace: string, key: string, value: unknown): number {
    const previous = this.versions.get(namespace)?.get(key) ?? 0;
    const version = previous + 1;
    const valueJson = JSON.stringify(value);
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO configs (namespace, key, value_json, version, updated_at)
         VALUES (@namespace, @key, @value, @version, @now)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value_json = @value, version = @version, updated_at = @now`,
      )
      .run({ namespace, key, value: valueJson, version, now });
    this.db
      .prepare(
        `INSERT INTO config_history (namespace, key, value_json, version, changed_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(namespace, key, valueJson, version, now);
    this.cacheSet(namespace, key, value, version);
    return version;
  }

  private notify(namespace: string, key: string, value: unknown): void {
    for (const listener of this.listeners) listener(namespace, key, value);
  }
}
