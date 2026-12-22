/**
 * 配置脱敏与导出（纯函数、零依赖）：把「当前配置」整理成可分享的配置文件模板。
 *
 * 用途：GET /api/v1/config/export 与 scripts/export-config.mjs 共用——
 * 前者永远脱敏；后者默认脱敏，--include-secrets 时只统计不改值。
 * 导出口径见 ConfigExportMode（默认 changed = 用户改过且 ≠ 代码默认值）。
 *
 * 脱敏规则（redactConfigTree；输入 {namespace:{key:value}}，输出为深拷贝，原树不动）：
 * ① 注册表标了 secret 的键（secretKeys，'namespace.key'）→ ""；
 * ② 深度遍历对象/数组：键名形似凭据（SENSITIVE_KEY_PATTERN）的字符串值 → ""
 *    （该键下嵌套的对象/数组里的字符串同样抹掉；数字/布尔如 memory.l1TokenBudget 不受影响；
 *    json 数组里的凭据也靠这条——如 mcp.servers[].authHeader、o5-adapter.savedEndpoints[].backendToken、brain.savedModels[].apiKey）；
 *    环境变量表（键名 env / environment / envVars，如 agent-runner.profiles.<档位>.env）下的值一律视为凭据；
 * ③ 任意字符串值形似凭据（sk- / JWT / Bearer / GitHub / Slack / AWS AccessKey，外加
 *    registerSecretValuePattern 登记的本发行自建服务 Key 前缀）→ 整串 ""；
 * ④ 字符串里的 URL：去掉 userinfo（user:pass@）与敏感查询参数（key/token/sig/signature/
 *    access_token/api_key/apikey/secret/auth 及 *_token、*_secret 等），URL 其余部分原样保留；
 * ⑤ 出现本机用户目录（/Users/<name>/、/home/<name>/）或邮箱：只记 warnings，不改值。
 *
 * redactions / warnings 只含路径与原因，绝不含值（可放心打到终端、写进模板说明）。
 */

/** 配置树形状：{ namespace: { key: value } }。 */
export type ConfigTree = Record<string, Record<string, unknown>>;

export interface RedactConfigOptions {
  /** 注册表标 secret 的键，形如 'brain.apiKey'（规则①）。 */
  secretKeys?: Iterable<string>;
}

export interface RedactConfigResult {
  /** 脱敏后的深拷贝。 */
  tree: ConfigTree;
  /** 被抹掉 / 改写的位置（路径 + 原因，不含值），如 'brain.apiKey'、'mcp.servers[0].authHeader'。 */
  redactions: string[];
  /** 只提示不改值的线索（本机用户目录 / 邮箱），同样不含值。 */
  warnings: string[];
}

/** 规则②：键名形似凭据（只对字符串值生效；数字/布尔如 maxTokens 不受影响）。 */
export const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|token|secret|password|passwd|authorization|auth[_-]?header|cookie|credential|private[_-]?key|security[_-]?code)/i;

/**
 * 规则③：值本身形似凭据（命中即整串抹掉）。前缀前不能紧贴字母数字（「subtask-0123…」这类 ID 不误伤）。
 *
 * 这里只列**通用**形态（各家公有服务的令牌前缀）。自建服务有自己的 Key 前缀时，
 * 不要往这张表里塞，用 {@link registerSecretValuePattern} 在本发行的附加模块里登记（见下）。
 */
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}/,
  /eyJ[\w-]+\.[\w-]+\.[\w-]+/,
  // Bearer 后须跟 ≥8 位令牌字符：真令牌都满足；「Bearer 认证」「Bearer <token>」这类说明文字不误伤
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}/,
  /(?<![A-Za-z0-9])gh[pous]_[A-Za-z0-9]{20,}/,
  /(?<![A-Za-z0-9])xox[abpr]-\S+/,
  /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}/,
];

/**
 * 追加一条「值形似凭据」的判据（规则③）。幂等：同一个 source 只登记一次。
 *
 * 用途：本发行接的自建服务有自己的 Key 前缀（形如 `xxx_<32 位十六进制>`）时，
 * 在附加模块里登记进来，脱敏就对它生效 —— 不必把这些前缀写进公共规则表。
 */
export function registerSecretValuePattern(pattern: RegExp): void {
  if (SECRET_VALUE_PATTERNS.some((existing) => existing.source === pattern.source)) return;
  SECRET_VALUE_PATTERNS.push(pattern);
}

/**
 * 本发行自带的附加脱敏判据：模块名是运行期字符串，不走静态解析——没有这份文件
 * （不带自建服务的发行）就跳过，有就让它把自己的 Key 前缀登记进来。
 * 注意：走 CommonJS require，**只在编译产物（dist）里生效**；vitest 直接跑 TS 源码时解析不到，
 * 所以测试里要验这些前缀，请显式 registerSecretValuePattern(...)。
 */
const EXTRA_SECRET_PATTERNS_MODULE = ['.', 'config-redact-extra'].join('/');

function loadExtraSecretPatterns(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require(EXTRA_SECRET_PATTERNS_MODULE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    // 没有这份文件 = 本发行没有自建服务的 Key 前缀要脱敏，属正常形态；其它错误要说出来，但不拦启动
    if (code !== 'MODULE_NOT_FOUND' && code !== 'ERR_MODULE_NOT_FOUND') {
      // eslint-disable-next-line no-console
      console.warn(`[config-redact] 附加脱敏判据加载失败（已跳过，只影响这些前缀）：${String(error instanceof Error ? error.message : error)}`);
    }
  }
}

loadExtraSecretPatterns();

/** 规则④：文本里的 URL（scheme://…，到空白/引号/括号为止）。 */
const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>()`]+/g;

/** 规则④：敏感查询参数名（精确名 + 常见后缀形态，如 auth_token / client_secret / X-Amz-Signature）。 */
const SENSITIVE_QUERY_PARAM =
  /^(?:key|token|sig|signature|access_token|api_key|apikey|secret|auth)$|(?:^|[_.-])(?:token|secret|signature|sig|api_?key|password|passwd|credential)$/i;

/** 规则⑤：本机用户目录。 */
const USER_HOME_PATTERN = /(?:^|[^A-Za-z0-9_])\/(?:Users|home)\/[^/\s"'`]+\//;
/** 规则⑤：邮箱。 */
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/** 规则②：环境变量表键名（其下的值不论键名一律按凭据抹掉——如 OPENAI_BASE_URL 旁边常跟着 key）。 */
const ENV_TABLE_KEY_PATTERN = /^(env|envs|environment|env_?vars)$/i;

/** 键名是否形似凭据（规则②；配置文件层也用它判断「留空的敏感项 = 未提供」）。 */
export function isSensitiveKeyName(name: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(name);
}

/** 字符串是否形似凭据（规则③）。 */
export function looksLikeSecretValue(text: string): boolean {
  return SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(text));
}

const PLAIN_PATH_SEGMENT = /^[A-Za-z_$][\w$-]*$/;

function childPath(base: string, key: string): string {
  return PLAIN_PATH_SEGMENT.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`;
}

function decodeParamName(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
}

/** 单个 URL：去 userinfo + 敏感查询参数（字符串手术，不经 new URL 以免改写其余部分的编码）。 */
function sanitizeUrl(url: string): { url: string; removed: string[] } {
  const removed: string[] = [];
  let out = url;
  const authority = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*)([\s\S]*)$/.exec(out);
  if (authority !== null) {
    const [, scheme = '', host = '', rest = ''] = authority;
    const at = host.lastIndexOf('@');
    if (at >= 0) {
      out = `${scheme}${host.slice(at + 1)}${rest}`;
      removed.push('userinfo');
    }
  }
  const queryStart = out.indexOf('?');
  if (queryStart >= 0) {
    const hashStart = out.indexOf('#', queryStart);
    const query = out.slice(queryStart + 1, hashStart >= 0 ? hashStart : undefined);
    const kept: string[] = [];
    const dropped: string[] = [];
    for (const part of query.split('&')) {
      if (part === '') continue;
      const name = decodeParamName(part.split('=')[0] ?? '');
      if (SENSITIVE_QUERY_PARAM.test(name)) dropped.push(name);
      else kept.push(part);
    }
    if (dropped.length > 0) {
      const hash = hashStart >= 0 ? out.slice(hashStart) : '';
      out = `${out.slice(0, queryStart)}${kept.length > 0 ? `?${kept.join('&')}` : ''}${hash}`;
      removed.push(...dropped.map((name) => `查询参数 ${name}`));
    }
  }
  return { url: out, removed };
}

class Redactor {
  readonly redactions: string[] = [];
  private readonly warningSet = new Set<string>();

  get warnings(): string[] {
    return [...this.warningSet];
  }

  /** 递归处理任意值；sensitiveName = 当前值（或其祖先）挂在形似凭据的键名下（规则②）。 */
  visit(value: unknown, path: string, sensitiveName: boolean): unknown {
    if (typeof value === 'string') return this.visitString(value, path, sensitiveName);
    if (Array.isArray(value)) return value.map((item, index) => this.visit(item, `${path}[${index}]`, sensitiveName));
    if (typeof value === 'object' && value !== null) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [
          key,
          this.visit(child, childPath(path, key), sensitiveName || isSensitiveKeyName(key) || ENV_TABLE_KEY_PATTERN.test(key)),
        ]),
      );
    }
    return value;
  }

  /** 规则①：注册表 secret 键整值抹空（secret 字段本是字符串；本就为空的不记）。 */
  blankSecret(value: unknown, path: string): string {
    const empty = value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
    if (!empty) this.redactions.push(path);
    return '';
  }

  private visitString(text: string, path: string, sensitiveName: boolean): string {
    if (text.trim() === '') return text;
    if (sensitiveName || looksLikeSecretValue(text)) {
      this.redactions.push(path);
      return '';
    }
    const removed: string[] = [];
    const sanitized = text.replace(URL_IN_TEXT, (match) => {
      const result = sanitizeUrl(match);
      removed.push(...result.removed);
      return result.url;
    });
    if (removed.length > 0) {
      const kinds = [...new Set(removed)].map((kind) => (kind === 'userinfo' ? '账号密码（userinfo）' : kind));
      this.redactions.push(`${path}（URL 已去掉${kinds.join('、')}）`);
    }
    if (USER_HOME_PATTERN.test(sanitized)) this.warningSet.add(`${path}：含本机用户目录路径（/Users/… 或 /home/…），换机器后可能不存在`);
    if (EMAIL_PATTERN.test(sanitized)) this.warningSet.add(`${path}：含邮箱地址，分享前确认`);
    return sanitized;
  }
}

/**
 * 配置树脱敏（规则见文件头）。namespace 下的值不是对象时原样保留（配置文件层本就会忽略它）。
 */
export function redactConfigTree(tree: ConfigTree, options: RedactConfigOptions = {}): RedactConfigResult {
  const secretKeys = new Set(options.secretKeys ?? []);
  const redactor = new Redactor();
  const out: ConfigTree = {};
  for (const [namespace, values] of Object.entries(tree)) {
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      out[namespace] = values;
      continue;
    }
    const redacted: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(values)) {
      const path = childPath(namespace, key);
      redacted[key] = secretKeys.has(`${namespace}.${key}`)
        ? redactor.blankSecret(value, path)
        : redactor.visit(value, path, isSensitiveKeyName(key));
    }
    out[namespace] = redacted;
  }
  return { tree: out, redactions: redactor.redactions, warnings: redactor.warnings };
}

// ─── 导出树 / 导出文档 ───────────────────────────────────────

/** 导出用的注册表视图（ns / 键 / 代码默认值 / 锁定标记）。 */
export interface ConfigExportFieldSpec {
  key: string;
  defaultValue: unknown;
  /** 锁定项（协议契约等）永不导出——配置文件层也会丢弃它。 */
  locked?: boolean;
}

export interface ConfigExportNamespaceSpec {
  namespace: string;
  fields: ConfigExportFieldSpec[];
}

/**
 * 导出口径：
 * - changed（默认）：用户真正改过（DB version>1 / 配置文件提供）且当前值 ≠ 代码默认值——
 *   早年 seedDefaults 落库（version=1）、后来代码默认已变的陈旧种子值不算「现在的配置」；
 * - non-default：只要当前值 ≠ 代码默认值（含陈旧种子值，旧口径）；
 * - all：全部非锁定键（含与默认值相同的）。
 */
export type ConfigExportMode = 'changed' | 'non-default' | 'all';

/** 单键的导出取值（由调用方按自己的数据源拼：网关读 ConfigService，脚本读库拷贝）。 */
export interface ConfigExportEntry {
  /** 当前值；undefined = 没有配置值（按代码默认值算）。 */
  value?: unknown;
  /** 用户改过（DB version>1 / 配置文件提供 / 命令行 --set）。 */
  changed?: boolean;
  /** 强制导出（命令行 --set），无视口径。 */
  forced?: boolean;
  /** 强制排除（命令行 --exclude）。 */
  excluded?: boolean;
}

export interface BuildConfigExportTreeOptions {
  /** 缺省 'changed'。 */
  mode?: ConfigExportMode;
}

/** 键顺序无关的 JSON 规范串（深比较用；数组保序）。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'undefined';
}

/** 两个 JSON 值是否等价（对象键序无关）。 */
export function configValueEquals(a: unknown, b: unknown): boolean {
  return canonicalJson(a) === canonicalJson(b);
}

/**
 * 拼导出树：namespace 按字典序（稳定）、键按注册表顺序；锁定项与未注册键一律不出。
 * entryOf 返回 undefined = 该键既没配置值也没被改过。
 */
export function buildConfigExportTree(
  namespaces: ConfigExportNamespaceSpec[],
  entryOf: (namespace: string, key: string) => ConfigExportEntry | undefined,
  options: BuildConfigExportTreeOptions = {},
): ConfigTree {
  const mode = options.mode ?? 'changed';
  const tree: ConfigTree = {};
  const sorted = [...namespaces].sort((a, b) => (a.namespace < b.namespace ? -1 : a.namespace > b.namespace ? 1 : 0));
  for (const spec of sorted) {
    const values: Record<string, unknown> = {};
    for (const field of spec.fields) {
      if (field.locked === true) continue;
      const entry = entryOf(spec.namespace, field.key) ?? {};
      if (entry.excluded === true) continue;
      const value = entry.value === undefined ? field.defaultValue : entry.value;
      if (value === undefined) continue;
      if (entry.forced !== true) {
        if (mode !== 'all' && configValueEquals(value, field.defaultValue)) continue;
        if (mode === 'changed' && entry.changed !== true) continue;
      }
      values[field.key] = value;
    }
    if (Object.keys(values).length > 0) tree[spec.namespace] = values;
  }
  return tree;
}

/**
 * 命令行 `--set <ns.key>=<json值>` 解析：值按 JSON 解析，失败按原字符串（如 deepseek-v4 → "deepseek-v4"）。
 * 返回 undefined = 形状不对（缺 '=' / 缺 '.'）。
 */
export function parseConfigSetArg(arg: string): { namespace: string; key: string; value: unknown } | undefined {
  const eq = arg.indexOf('=');
  if (eq <= 0) return undefined;
  const target = arg.slice(0, eq).trim();
  const dot = target.indexOf('.');
  if (dot <= 0 || dot === target.length - 1) return undefined;
  const raw = arg.slice(eq + 1);
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    value = raw;
  }
  return { namespace: target.slice(0, dot), key: target.slice(dot + 1), value };
}

export interface ConfigExportDocumentMeta {
  redactions: string[];
  warnings: string[];
  /** true = 未脱敏（仅本机脚本 --include-secrets）。 */
  secretsIncluded?: boolean;
  /** 导出口径（写进说明）；缺省 'changed'。 */
  mode?: ConfigExportMode;
  /** 导出时间（ISO 串；缺省取当前时间）。 */
  exportedAt?: string;
}

const EXPORT_MODE_NOTE: Record<ConfigExportMode, string> = {
  changed: '只含改过（设置页写入过 / 配置文件提供）且与代码默认值不同的项',
  'non-default': '只含与代码默认值不同的项',
  all: '含全部可配置项',
};

/**
 * 组装可直接落盘的配置文件：根上 $comment（说明）/ $redacted（被抹位置）/ $warnings（提示），
 * 均为非对象值——配置文件层加载时静默忽略；其余键即 {namespace:{key:value}}。
 */
export function buildConfigExportDocument(tree: ConfigTree, meta: ConfigExportDocumentMeta): Record<string, unknown> {
  const comment = [
    `CPM-o Desktop 配置文件（导出自当前生效配置，${EXPORT_MODE_NOTE[meta.mode ?? 'changed']}；导出时间 ${meta.exportedAt ?? new Date().toISOString()}）。`,
    '放到 ~/.cpm-harness/config.json（或用环境变量 CPM_CONFIG_FILE 指向本文件）后重启应用即生效；可删掉不需要的项。',
    '优先级：配置文件 > 设置页 > 代码默认值；文件里写了的项在设置页只读，要改请改本文件后重启。',
    meta.secretsIncluded === true
      ? '警告：本文件含明文密钥，勿外传、勿提交仓库。'
      : '密钥 / 令牌已抹为空串（位置见 $redacted），请自行填写；留空则沿用设置页或环境变量里的值。',
    '密钥留空（""）不会锁定设置页，可在文件里填，也可在设置页填。',
    '根上以 $ 开头的说明项加载时忽略。',
  ].join('');
  return {
    $comment: comment,
    ...(meta.redactions.length > 0 ? { $redacted: [...meta.redactions] } : {}),
    ...(meta.warnings.length > 0 ? { $warnings: [...meta.warnings] } : {}),
    ...tree,
  };
}
