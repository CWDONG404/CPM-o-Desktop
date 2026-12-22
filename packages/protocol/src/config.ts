/**
 * 配置中心共享类型（architecture.md §10.5 配置驱动原则）。
 *
 * core 侧 ConfigService/ConfigRegistry 与 admin-server 配置 API、admin-web
 * 通用配置表单共用同一组 descriptor 类型 —— schema 驱动渲染，不为每个模块手写配置页。
 *
 * 取值优先级（file-first）：配置文件（CPM_CONFIG_FILE 及其 $include，仅文件里实际写了的键）
 * > 配置中心（SQLite，设置页写入）> 代码默认值；文件写了的键在设置页只读、网关拒写。
 */

/** 三档分层展示：常用 / 高级(折叠) / 锁定(只读，需标注锁定原因)。 */
export type ConfigFieldTier = 'common' | 'advanced' | 'locked';

/** 通用表单支持的字段渲染类型（其余复杂结构一律落到 json 编辑器兜底）。 */
export type ConfigFieldKind = 'string' | 'number' | 'boolean' | 'enum' | 'string[]' | 'json' | 'secret';

/** 每字段 UI 提示：配置项一律带默认值和一句话说明（界面复杂度纪律）。 */
export interface ConfigFieldUiHint {
  label: string;
  /** 一句话说明。 */
  help?: string;
  tier: ConfigFieldTier;
  /** tier === 'locked' 时必填：锁定原因（协议契约/训练锁定项等）。 */
  lockReason?: string;
  /**
   * 密钥字段（kind 渲染为 'secret'）：存库为原文（本地单机库，字段 help 里注明），
   * 但 describe/registry/history 读取路径一律脱敏为 SecretFieldValue，绝不回传原文；
   * 空字符串写入 = 清除，取值回退对应环境变量。取值链：配置文件 > 配置中心 > 环境变量（每级空串视为未提供）。
   */
  secret?: boolean;
  /**
   * 联动显示：只在同 namespace 的 key 字段（表单当前草稿值）属于 equals 时渲染本字段
   * （如 asr 的本机 / 外部两套字段按 provider 切换）。只影响设置页表单的显示，不影响取值、校验与保存。
   */
  visibleWhen?: ConfigFieldVisibleWhen;
}

/** 字段联动显示条件（见 ConfigFieldUiHint.visibleWhen）。 */
export interface ConfigFieldVisibleWhen {
  key: string;
  equals: readonly string[];
}

/** secret 字段在 describe/registry 输出中的脱敏形态（绝不回传原文）。 */
export interface SecretFieldValue {
  /** 配置中心是否已设置（未设置时取值回退环境变量）。 */
  set: boolean;
  /** 形如 'sk-***abc'；未设置为空串。 */
  masked: string;
}

/**
 * 字段当前值的来源（= 取值优先级）：file=配置文件层 > db=配置中心（设置页写入）> default=代码默认值。
 * file 来源的字段在设置页只读：网关对它的写入抛 ConfigValidationError（HTTP 400），须改文件后重启。
 */
export type ConfigValueSource = 'file' | 'db' | 'default';

/** 单字段描述（schema-as-JSON + uiHint + 默认值 + 当前值）。 */
export interface ConfigFieldDescriptor {
  key: string;
  kind: ConfigFieldKind;
  /** kind === 'enum' 时的可选项。 */
  enumOptions?: string[];
  defaultValue: unknown;
  value: unknown;
  /** 当前值来源（GUI 据此把配置文件提供的字段置为只读并标「配置文件」）。 */
  source?: ConfigValueSource;
  /** source === 'file' 时：提供该键最终值的具体文件（根文件或某个 $include，绝对路径）。 */
  sourceFile?: string;
  uiHint: ConfigFieldUiHint;
}

/** 被配置文件 $include 跳过的引用（GET /config/source）。 */
export interface ConfigIncludeError {
  /** 解析后的目标绝对路径；非法 $include 声明时为声明所在文件。 */
  path: string;
  /** 声明该引用的配置文件绝对路径。 */
  includedFrom: string;
  reason: string;
}

/** 取值优先级口径：file-first = 配置文件 > 设置页（配置中心）> 代码默认值。 */
export type ConfigPriority = 'file-first';

/** 配置文件层信息（GET /config/source）。 */
export interface ConfigSourceInfo {
  /** 取值优先级（恒为 'file-first'；旧构建无此字段 = 设置页优先的老口径）。 */
  priority: ConfigPriority;
  /** 根配置文件路径（未启用为 undefined）。 */
  configFile?: string;
  /** 根文件是否存在且成功解析。 */
  fileLoaded: boolean;
  /** 成功解析的根文件和 $include 文件（绝对路径、去重）。 */
  loadedFiles: string[];
  /** 被跳过的 include（缺失/损坏/非法声明/循环引用）。 */
  includeErrors: ConfigIncludeError[];
  /** 合并后的配置文件层里出现的 namespace。 */
  fileNamespaces: string[];
  /** 启动时因未知键 / 校验失败 / 锁定项而被丢弃的文件键（指路修文件）。 */
  dropped: Array<{ namespace: string; key: string; reason: string }>;
}

/** 单 namespace 描述（管理界面按此自动渲染表单）。 */
export interface ConfigNamespaceDescriptor {
  namespace: string;
  label: string;
  description?: string;
  /** 该配置面是否提供连通性真检测（界面据此渲染「测试连接」按钮）。 */
  checkable?: boolean;
  /** 配置文件层是否提供了本组的值（这些字段优先于设置页且只读；逐字段见 source / sourceFile）。 */
  fileOverrides?: boolean;
  /** namespace 当前版本（取各 key 版本最大值，0 表示尚无写入）。 */
  version: number;
  fields: ConfigFieldDescriptor[];
}

/** config_history 表行。 */
export interface ConfigHistoryEntry {
  id: number;
  namespace: string;
  key: string;
  value: unknown;
  version: number;
  changedAt: number;
}

export interface ConfigUpdateResult {
  namespace: string;
  version: number;
}

/** GET /config/export 的附件文件名（Content-Disposition）。 */
export const CONFIG_EXPORT_FILENAME = 'cpmo-desktop.config.json';

/**
 * 当前生效配置的脱敏导出（GET /config/export）：可直接落盘为配置文件的模板。
 * 只含用户真正改过（配置文件提供 / 设置页写过即 DB version>1）且与代码默认值不同的键
 * （陈旧种子值、锁定项与未注册键不出）；密钥一律抹为 ""。
 */
export interface ConfigExportResult {
  /**
   * 文件内容：根上 $comment（放置路径 / 优先级 / 密钥需自填）、$redacted（被抹位置）、
   * $warnings（本机路径 / 邮箱提示）均为非对象值，配置文件层加载时静默忽略；其余键为 {namespace:{key:value}}。
   */
  document: Record<string, unknown>;
  /** 被抹掉 / 改写的位置（路径 + 原因，不含值）。 */
  redactions: string[];
  /** 只提示不改值的线索（不含值）。 */
  warnings: string[];
}

/** 连通性真检测结果（真发请求，不是查配置项是否非空）。 */
export interface ConfigCheckResult {
  ok: boolean;
  latencyMs: number;
  /** 一句话结果：成功=端点/模型摘要；失败=什么坏了、怎么修（指路不抒情）。 */
  detail: string;
  checkedAt: number;
}

/**
 * admin-server 面向配置中心的网关接口（由 @cpmo/core 实现并注入，
 * admin-server 不直接依赖 zod schema）。
 */
export interface ConfigGateway {
  describeAll(): ConfigNamespaceDescriptor[];
  describe(namespace: string): ConfigNamespaceDescriptor | undefined;
  /**
   * 校验（zod）+ 落库；locked 字段与配置文件提供的字段拒绝写入（后者报错指明文件路径，须改文件后重启）。
   * 抛 ConfigValidationError（HTTP 400）/ ConfigNamespaceNotFoundError（404）。
   */
  update(namespace: string, values: Record<string, unknown>): ConfigUpdateResult;
  history(namespace: string): ConfigHistoryEntry[];
  /**
   * 连通性真检测：用「当前配置 + 未保存草稿（可选）」真发一次请求。
   * 未提供检测器抛 ConfigValidationError；网络/鉴权失败不抛错，落在 result.ok=false。
   */
  check(namespace: string, draftValues?: Record<string, unknown>): Promise<ConfigCheckResult>;
  /** 配置文件层信息（优先级口径 / 路径 / 实际载入文件 / include 错误 / 被丢弃的键）。 */
  source(): ConfigSourceInfo;
  /** 当前生效配置的脱敏导出（永远脱敏，没有带密钥的选项）。 */
  exportConfig(): ConfigExportResult;
}

/** namespace 未注册。 */
export class ConfigNamespaceNotFoundError extends Error {
  constructor(namespace: string) {
    super(`config namespace not found: ${namespace}`);
    this.name = 'ConfigNamespaceNotFoundError';
  }
}

/** 校验失败（zod 拒绝 / 未知字段 / 锁定字段 / 配置文件提供的字段）。 */
export class ConfigValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigValidationError';
  }
}
