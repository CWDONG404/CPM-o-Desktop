/**
 * @cpmo/core 内部常量（跨包共享常量在 @cpmo/protocol/constants）。
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * 仓库根推导（数据根 / 动态工具目录的默认父目录）。
 * 不能直接用 process.cwd()：从子包目录启动（如 packages/admin-server）会把库建到子包下。
 * 解析策略：从 cwd 向上找最近的 pnpm-workspace.yaml 作为仓库根，找不到再回退 cwd。
 * 注意这些常量在模块加载期求值：桌面入口必须在 import @cpmo/core 之前设好环境变量 / chdir。
 */
export function resolveWorkspaceRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

/** 非空环境变量值（空串视同未设，防 `CPM_DATA_DIR=` 把数据根落到 cwd）。 */
function envPath(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value !== undefined && value !== '' ? path.resolve(value) : undefined;
}

/**
 * 数据根目录（库 / 工作区 / 录音 / 感知模型的共同父目录）。
 * 默认 <仓库根>/data；桌面端与沙盒经 CPM_DATA_DIR 指到用户目录（如 ~/.cpm-harness/data），
 * 否则从 Finder 拉起的进程 cwd=/ 会把数据建到根目录下。
 */
export const DEFAULT_DATA_DIR = envPath('CPM_DATA_DIR') ?? path.resolve(resolveWorkspaceRoot(), 'data');

/** SQLite 库文件默认位置（<数据根>/harness.db，可被 CPM_DB_FILE 或配置覆盖）。 */
export const DEFAULT_DB_FILE = process.env.CPM_DB_FILE ?? path.join(DEFAULT_DATA_DIR, 'harness.db');

/** 内存库标识（测试用）。 */
export const MEMORY_DB = ':memory:';

/**
 * schema 迁移版本（PRAGMA user_version）。v1–v23 是 sqlite.ts 的 MIGRATIONS 数组（下标 = 版本 - 1）；
 * v24 起各开发线各占一个版本号、守卫式共存（见 sqlite.ts GUARDED_MIGRATIONS：v24 内部工具清理线 / v25 持久化线 /
 * v26 后台主动性线 / v27 审查与冒烟修复 / v28 路由线的过期提示词换新 … v33 音色库 / v34 照片 / v35 长期记忆事件 / v36 记忆事件合表 / v37 o5 v5 默认值与旧方言条目归一），按版本号升序执行。
 */
export const SCHEMA_VERSION = 37;

/** 配置项首次写入（含种子默认值）的版本号。 */
export const CONFIG_INITIAL_VERSION = 1;

/** L1 注入 system.segments 时默认最多取多少条（可经配置中心覆盖）。 */
export const MEMORY_L1_DEFAULT_MAX_ENTRIES = 20;

/** L1 注入预算（token，硬约束"几百 token"；可经配置中心覆盖）。 */
export const MEMORY_L1_DEFAULT_TOKEN_BUDGET = 400;

/** 中文语境下 token 数 → 字符数的粗略估算系数（预算截断用）。 */
export const CHARS_PER_TOKEN_ESTIMATE = 2;

/** Fork 模块每订阅者默认背压队列容量（慢消费者丢帧，不拖累小脑时钟）。 */
export const FORK_DEFAULT_QUEUE_CAPACITY = 8;

/** G1 入口硬闸默认参数。 */
export const G1_DEFAULT_MIN_PRIORITY = 0;
export const G1_DEFAULT_TTL_MS = 5_000;
export const G1_DEFAULT_MAX_QUEUE = 64;
export const G1_DEFAULT_MAX_HIGH_QUEUE = 16;
export const G1_DEFAULT_HIGH_PRIORITY_THRESHOLD = 2;

/** tool_result 流式切片大小（单片保持在回填上限内）。 */
export const TOOL_RESULT_DELTA_CHUNK_BYTES = 1_024;

/** 大搜 RRF 融合常数 k（标准取值）。 */
export const SEARCH_RRF_K = 60;

/** 向量索引回灌巡检间隔（ms）：embedding 端点恢复后自动补齐缺向量的存量行。 */
export const SEARCH_REINDEX_INTERVAL_MS = 10 * 60_000;

/** 大搜默认返回条数。 */
export const SEARCH_DEFAULT_TOP_K = 10;

// ─── 监控（§12.5，阈值默认值；运行时以配置中心为准） ───────────

/** metrics_events 环形保留天数。 */
export const METRICS_DEFAULT_RETENTION_DAYS = 7;

/** 摘要/告警默认统计窗口（ms）。 */
export const METRICS_DEFAULT_WINDOW_MS = 5 * 60_000;

/** event-loop lag 采样间隔（ms，音频时钟哨兵）。 */
export const METRICS_LAG_SAMPLE_INTERVAL_MS = 200;

/** event-loop lag 聚合落库间隔（ms，原始样本只驻内存）。 */
export const METRICS_LAG_FLUSH_INTERVAL_MS = 10_000;

/** event-loop lag 内存环容量（200ms × 3000 = 10 分钟）。 */
export const METRICS_LAG_RING_CAPACITY = 3_000;

/** 保留期清理巡检间隔（ms）。 */
export const METRICS_PURGE_INTERVAL_MS = 60 * 60_000;

/** 告警阈值实验期基线（handoff 验收 §性能 3；均可在配置中心调整）。 */
export const METRICS_ALERT_UNIT_RTT_P95_MS = 1_000;
export const METRICS_ALERT_DELEGATION_P50_MS = 15_000;
export const METRICS_ALERT_EVENT_LOOP_P99_MS = 50;

/** 委派 trace 默认返回条数 / 原始事件默认查询条数。 */
export const METRICS_DELEGATIONS_DEFAULT_LIMIT = 20;
export const METRICS_RECENT_DEFAULT_LIMIT = 100;

/** 委派 trace 聚合时扫描的原始事件条数上限。 */
export const METRICS_DELEGATION_SCAN_LIMIT = 2_000;

/** 端到端回合 trace：落库保留天数（环形，与 metrics 同节奏巡检清理）。 */
export const TURN_TRACE_RETENTION_DAYS = 7;

/** 端到端回合 trace：默认返回条数 / 成功率默认统计窗口。 */
export const TURN_TRACE_DEFAULT_LIMIT = 20;
export const TURN_TRACE_DEFAULT_STATS_WINDOW_MS = 60 * 60_000;

/** 单回合 span 上限（防异常回合撑爆内存/落库；超限丢新 span，根 span attrs 记 truncated）。 */
export const TURN_TRACE_MAX_SPANS = 200;

// ─── wire-events 台账（wire-ledger；配置运行时以配置中心 namespace 'wire-ledger' 为准） ───

/**
 * 环形保留的**对话**数上限默认值（超过删最旧对话的全部台账行）。
 * 一段对话 = 浏览器侧 interaction-* 台账 + 模型侧 sess_* 台账，合计只占一个名额。
 */
export const WIRE_LEDGER_DEFAULT_MAX_SESSIONS = 200;

/** v25 之前的保留默认值（按台账会话计数）：未被改过的种子值随 v25 迁移改成新默认。 */
export const WIRE_LEDGER_LEGACY_MAX_SESSIONS = 50;

/**
 * 浏览器侧交互台账会话 id 前缀（admin-server session-bridge 生成 interaction-<ts>-<n>）：
 * 收到带 core 会话 id 的 session.state 前它还是「建立中」的对话，保留计数时最新的一个先不占名额。
 */
export const WIRE_INTERACTION_SESSION_PREFIX = 'interaction-';

/** 媒体帧聚合分桶宽度（ms）：按秒聚合成一条 media.summary，避免 1 行/帧刷爆表。 */
export const WIRE_LEDGER_MEDIA_BUCKET_MS = 1_000;

/** 媒体摘要 preview 截取字符数（对账用，不足以还原媒体）。 */
export const WIRE_MEDIA_PREVIEW_CHARS = 48;

/** 按秒聚合的媒体帧事件类型（其余事件 1 行/条落账）。 */
export const WIRE_MEDIA_FRAME_EVENT_TYPES: readonly string[] = ['audio.chunk', 'audio.out', 'video.frame'];

/** 媒体聚合行的事件类型。 */
export const WIRE_EVENT_TYPE_MEDIA_SUMMARY = 'media.summary';

/** 陈旧媒体桶巡检间隔（ms）：桶跨过分界后即使无新帧也会被冲刷落账。 */
export const WIRE_MEDIA_FLUSH_INTERVAL_MS = 2_000;

/** listSessions 默认返回条数。 */
export const WIRE_SESSIONS_DEFAULT_LIMIT = 100;

/** listEvents 默认返回条数。 */
export const WIRE_EVENTS_DEFAULT_LIMIT = 200;

/** o5-adapter 未绑定会话时台账行的兜底 sessionId。 */
export const WIRE_DEFAULT_O5_SESSION = 'o5-adapter';

// ─── Executor 执行器子系统（§9.5，默认值；策略运行时以配置中心 namespace 'executor' 为准） ───

/** 工作区根目录（<数据根>/workspaces/<task_id>/；测试可经 ExecutorService 配置覆盖）。 */
export const WORKSPACES_ROOT = path.join(DEFAULT_DATA_DIR, 'workspaces');

/** 执行默认整体超时（ms）。 */
export const EXEC_DEFAULT_TIMEOUT_MS = 60_000;

/** stdout/stderr 上总线的分片大小（有界分片：不让单条事件撑爆总线/落库审计）。 */
export const EXEC_EVENT_CHUNK_BYTES = 1_024;

/** 审计 output_head 截断字节数（stdout+stderr 合并头部）。 */
export const EXEC_OUTPUT_HEAD_BYTES = 4_096;

/** 聚合结果里单流的内存捕获上限（完整流走事件/审计，不无界驻内存）。 */
export const EXEC_RESULT_BUFFER_BYTES = 65_536;

/**
 * 单行上限（字符）：执行器按行回调与 ACP 的 NDJSON 读取共用——超出的行截断（按行回调附截断标记 / NDJSON 整行丢弃并回错），
 * 残行不无界增长、换行扫描是增量的（无换行的大输出不会每个分片都整段重扫，事件循环不被卡住，红线 1）。
 */
export const EXEC_LINE_MAX_CHARS = 1_048_576;

/**
 * 每次运行每个流最多上总线（随之全量落 bus_messages）的输出字节数；超出只发一条说明，进程内 onEvent / onLine 照常拿全量。
 * 防大输出把总线与台账灌爆、拖住事件循环，也少落一份可能含密钥的原文。
 */
export const EXEC_BUS_STREAM_MAX_BYTES = 262_144;

/**
 * executor_runs.driver 的占位值：子智能体运行已受理（agent-runner 落了行）、CLI 进程还没起（或从没起过）。
 * 执行器的审计查询（listRuns / getRun）不返回这类行；进程起来后 executor 的审计 upsert 把 driver 改回真实驱动。
 */
export const EXEC_AGENT_PENDING_DRIVER = 'agent-runner';

/** 脱敏替换串（运行日志 / 总线 / executor_runs 同口径）。 */
export const EXEC_REDACTED = '***';

/** 登记为密钥的最短长度（过短的值不登记，免得误伤正文）。 */
export const EXEC_SECRET_MIN_CHARS = 8;

/**
 * 宿主上次被 SIGKILL / OOM 后残留的 detached 进程组：启动时只清「组长还在、组号与命令名都对得上、启动时间与登记时间相差
 * 不超过这么多毫秒」的组（ps 的启动时间只精确到秒；差得多说明 pid 已被复用，宁可放过不误杀）。
 */
export const EXEC_ORPHAN_START_TOLERANCE_MS = 3_000;

/** SIGTERM 后宽限期，超过补 SIGKILL（ms）。 */
export const EXEC_KILL_GRACE_MS = 2_000;

/** 取消/超时：先发 SIGINT（让 CLI agent 优雅收尾），超过该宽限再升级 SIGTERM（ms）。 */
export const EXEC_INTERRUPT_GRACE_MS = 1_500;

/** 组长退出后清剿同组残留进程：SIGTERM 后的宽限，超过补 SIGKILL（ms）。 */
export const EXEC_REAP_GRACE_MS = 500;

/** 有软停止钩子的运行（如经 stdin 发 interrupt 的 CLI agent）：钩子之后等这么久再开始发信号（ms）。 */
export const EXEC_SOFT_STOP_GRACE_MS = 1_000;

/** 执行事件总线 topic。 */
export const BUS_TOPIC_EXECUTOR = 'executor';

/** local 驱动默认允许清单前缀（空数组 = 实验期不限制，仅 blockPatterns 兜底）。 */
export const EXEC_DEFAULT_ALLOW_PREFIXES: string[] = [];

/** local 驱动默认阻断模式（正则源串，匹配整条命令行即拦截）。 */
export const EXEC_DEFAULT_BLOCK_PATTERNS: string[] = [
  'rm\\s+-rf?\\s+[/~]',
  '\\bsudo\\b',
  '\\bmkfs\\b',
  '\\bshutdown\\b',
  '\\breboot\\b',
  ':\\(\\)\\s*\\{',
];

/** POSIX 子进程默认透传的宿主环境变量（PATH 之外的最小集）。 */
export const EXEC_POSIX_ENV_KEYS: readonly string[] = ['PATH', 'HOME', 'LANG', 'TMPDIR'];

/**
 * Windows 子进程离不开的系统变量（只在 Windows 宿主上追加；值本身不含密钥）：缺 SystemRoot 时 Winsock 初始化失败（子进程连不了网）、
 * Python 起不来；缺 PATHEXT / ComSpec 时 cmd 与 npm 的 .cmd 包装找不到可执行文件；缺 USERPROFILE / APPDATA / LOCALAPPDATA 时
 * CLI 找不到用户配置与 npm 全局目录；临时目录在 Windows 上叫 TEMP / TMP（不是 TMPDIR）。
 */
export const EXEC_WINDOWS_ENV_KEYS: readonly string[] = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'CommonProgramFiles',
  'TEMP',
  'TMP',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
];

/** 按平台取子进程默认透传的变量名（Windows = POSIX 基础集 + 系统变量）。 */
export function execBaseEnvKeys(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === 'win32' ? [...EXEC_POSIX_ENV_KEYS, ...EXEC_WINDOWS_ENV_KEYS] : EXEC_POSIX_ENV_KEYS;
}

/** 子进程默认透传的宿主环境变量（本宿主平台；POSIX 上就是 PATH / HOME / LANG / TMPDIR）。 */
export const EXEC_BASE_ENV_KEYS: readonly string[] = execBaseEnvKeys();

// ─── agent-runner（§9.5 三件套之三；档位配置走配置中心 namespace 'agent-runner'） ───

/** CLI 子智能体档位默认整体超时（ms）：2 小时（等用户回答 / 批准的时间不计；2026-10 由 5 分钟放宽，与 brain 整任务总超时对齐）。 */
export const AGENT_RUNNER_DEFAULT_TIMEOUT_MS = 7_200_000;

/** agent 进度事件总线 topic。 */
export const BUS_TOPIC_AGENT_RUNNER = 'agent-runner';

/** 子智能体全局并发上限默认值（agent-runner.maxConcurrent；超出排队）。 */
export const AGENT_RUNNER_MAX_CONCURRENT = 3;

/** ACP 一轮 agent_message 文本的累计上限（字符；超出截断并注明，只存一份）。 */
export const AGENT_RUNNER_TURN_TEXT_MAX_CHARS = 1_048_576;

/**
 * 只能经命令行参数传任务正文的 CLI（generic 自定义档位）的正文上限（字节）：Linux 单个参数上限 128KB（MAX_ARG_STRLEN），
 * macOS 参数 + 环境总共约 1MB——超出时给清晰说明，而不是让 spawn 报 E2BIG。
 */
export const AGENT_RUNNER_ARGV_PAYLOAD_MAX_BYTES = 100_000;

/**
 * CLI agent 子进程通用透传的宿主环境变量（白名单制；**不含任何 provider 密钥**）：代理与证书、终端与 XDG 目录。
 * provider 变量按驱动另取（AGENT_RUNNER_PROVIDER_ENV）；档位 env 与驱动注入的变量不受此限，显式写入。
 */
export const AGENT_RUNNER_ENV_COMMON: readonly string[] = [
  // 代理与证书
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'all_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  // 终端与用户目录
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
];

/** 各 provider 的鉴权 / 端点变量（opencode 按档位 model 的 provider 前缀只取对应一组）。 */
export const AGENT_RUNNER_PROVIDER_KEYS: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN'],
  openai: ['OPENAI_API_KEY', 'OPENAI_BASE_URL'],
  xai: ['XAI_API_KEY'],
  deepseek: ['DEEPSEEK_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
};

/**
 * 按驱动只放行它自己要的那组 provider 变量（P2-7：claude 拿不到 OPENAI_API_KEY、codex 拿不到 ANTHROPIC_API_KEY……）。
 * opencode 是多 provider 的：档位 model 带已知 provider 前缀时只给那一组，否则给全部常见 provider；generic 一个都不给
 * （自定义 CLI 要什么请写进档位 env）。
 */
export const AGENT_RUNNER_PROVIDER_ENV: Readonly<Record<'claude' | 'codex' | 'grok' | 'opencode' | 'openhands' | 'dsh' | 'generic', readonly string[]>> = {
  claude: [...(AGENT_RUNNER_PROVIDER_KEYS.anthropic ?? []), 'ANTHROPIC_MODEL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
  codex: [...(AGENT_RUNNER_PROVIDER_KEYS.openai ?? []), 'CODEX_API_KEY', 'CODEX_HOME'],
  grok: [...(AGENT_RUNNER_PROVIDER_KEYS.xai ?? []), 'GROK_HOME'],
  opencode: Object.values(AGENT_RUNNER_PROVIDER_KEYS).flat(),
  openhands: ['LLM_API_KEY', 'LLM_BASE_URL', 'LLM_MODEL'],
  dsh: [...(AGENT_RUNNER_PROVIDER_KEYS.deepseek ?? []), 'DSH_HOME'],
  generic: [],
};

/** 透传值要当密钥抹掉的变量名（provider key / token / secret；代理地址带账号密码时另行登记）。 */
export const AGENT_RUNNER_SECRET_ENV_PATTERN = /(API_KEY|AUTH_TOKEN|OAUTH_TOKEN|_TOKEN|_SECRET)$/;

/** O5 后端鉴权 token 兜底环境变量名（优先配置中心 o5-adapter.backendToken）。 */
export const ENV_O5_BACKEND_TOKEN = 'O5_BACKEND_TOKEN';

/** embedding 端点 API key 兜底环境变量名（优先配置中心 search.embeddingApiKey）。 */
export const ENV_EMBEDDING_API_KEY = 'EMBEDDING_API_KEY';

// ─── brain 八中心工具面 / 记忆提炼 / 规则生成（§3 大脑职责） ───

/** Tavily web 搜索 API key 兜底环境变量名（优先配置中心 brain-tools.tavilyApiKey）。 */
export const ENV_TAVILY_API_KEY = 'TAVILY_API_KEY';

/** Serper（google.serper.dev）API key 兜底环境变量名（优先配置中心 brain-tools.serperApiKey）。 */
export const ENV_SERPER_API_KEY = 'SERPER_API_KEY';

/** Brave Search API key 兜底环境变量名（优先配置中心 brain-tools.braveApiKey）。 */
export const ENV_BRAVE_API_KEY = 'BRAVE_API_KEY';

/** Tavily 搜索端点（POST）。 */
export const TAVILY_ENDPOINT = 'https://api.tavily.com/search';

/** Serper 搜索端点（POST，Google 结果）。 */
export const SERPER_ENDPOINT = 'https://google.serper.dev/search';

/** Brave 搜索端点（GET，query string 传参）。 */
export const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';

/** AnySearch Free 搜索端点（POST，免 key 兜底）。 */
export const ANYSEARCH_ENDPOINT = 'https://api.anysearch.com/v1/search';

/** web_search 默认返回条数（与前台工具契约一致）。 */
export const WEB_SEARCH_DEFAULT_MAX_RESULTS = 10;

/** web_search 单条数上限（执行器钳制：超过按此截，防上下文膨胀）。 */
export const WEB_SEARCH_MAX_RESULTS_CAP = 10;

/** web_search 单服务商请求超时（ms）。 */
export const WEB_SEARCH_PROVIDER_TIMEOUT_MS = 15_000;

/** web_search 降级链总时限（ms）：超预算跳过剩余服务商（防串行 4 家最坏 4×15s）。 */
export const WEB_SEARCH_TOTAL_BUDGET_MS = 45_000;

/** search_memory 工具默认 top_k。 */
export const BRAIN_SEARCH_DEFAULT_TOP_K = 5;

// ─── brain 会话预热（warmupEnabled：会话开始时先打一发最小请求，消解首次委派冷启动） ───

/** 预热请求超时（ms）：独立于 ReAct 单轮 timeoutMs——超时也无妨，请求本身已触发服务端加载。 */
export const BRAIN_WARMUP_TIMEOUT_MS = 30_000;

/** 预热新鲜窗口（ms）：窗口内已预热过或有过成功的真实 LLM 调用则跳过，防每次会话白打一发。 */
export const BRAIN_WARMUP_FRESH_WINDOW_MS = 5 * 60_000;

/** 预热耗时指标 kind（value = 预热请求耗时 ms；payload.ok 标记成败，skipped 标记跳过原因）。 */
export const METRIC_KIND_BRAIN_WARMUP = 'brain_warmup_ms';

/** 长任务进度心跳默认间隔（ms）：单轮推理/工具执行超过此间隔仍未出结果时发 progress 中间消息。 */
export const BRAIN_PROGRESS_HEARTBEAT_MS = 30_000;

// ─── brain 编排：同轮并行工具 + 子任务（run_subtask；运行时以配置中心 brain.* 为准） ───

/** 同一轮里并发执行的工具调用数上限默认值（brain.maxParallelTools）。 */
export const BRAIN_MAX_PARALLEL_TOOLS = 4;

/**
 * 可并行工具清单默认值（brain.parallelSafeTools）：只读或彼此独立、无共享副作用的工具。
 * 清单外的工具（含 MCP 与未知工具）一律按原顺序串行；ask_user 永远串行（不在清单也不可加入）。
 */
export const BRAIN_PARALLEL_SAFE_TOOLS: readonly string[] = [
  'run_agent',
  'agent_status',
  'agent_run_detail',
  'scan_local_agents',
  'run_subtask',
  'web_search',
  'read_web',
  'search_memory',
  'calculate',
  'file_read',
  'todo_list',
];

/** 子任务轮数预算默认值（brain.subtaskMaxRounds；与顶层 BRAIN_MAX_ROUNDS=100 相称，2026-10 由 6 放宽）。 */
export const BRAIN_SUBTASK_MAX_ROUNDS = 20;

/** 每个父任务同时运行的子任务数上限默认值（brain.maxSubtasks；超出的排队）。 */
export const BRAIN_MAX_SUBTASKS = 3;

/** 子任务结果回给父任务的上限（UTF-8 字节；后台内部，不回填前台）。 */
export const BRAIN_SUBTASK_RESULT_MAX_BYTES = 8_192;

// ─── brain 单工具投信管道（前台委派固定协议） ───

/** 单任务最多同时挂起的前台管道数（超出最旧的先以【忽略】闭合，防 O5 侧调用堆积）。 */
export const BRAIN_PIPE_MAX_PER_TASK = 4;

/** scratchpad 会话便签：每任务最多抽取的工具结果条数 / 单条截断字符 / 总字符上限。 */
export const BRAIN_SCRATCHPAD_MAX_ITEMS = 3;
export const BRAIN_SCRATCHPAD_ITEM_CHARS = 180;
export const BRAIN_SCRATCHPAD_TOTAL_CHARS = 600;

/** 中途回复总线 topic（【回复:id】命中但线程继续跑：即时回填该管道，不发 task.done）。 */
export const BUS_TOPIC_TASK_FRONT_REPLY = 'brain.task.front_reply';

// ─── brain 对外委派会话（Brain-as-a-Service 会话版；运行时以配置中心 brain.apiSession* 为准） ───

/** 单会话委派轮数上限默认值（防单会话上下文无界增长）。 */
export const BRAIN_API_SESSION_DEFAULT_MAX_TURNS = 40;

/** 会话上下文注入预算默认值（字符）：超出时从最旧轮开始丢弃（新请求恒保留）。 */
export const BRAIN_API_SESSION_DEFAULT_CONTEXT_MAX_CHARS = 24_000;

/** 会话保留天数默认值：距 lastActiveAt 超期即清理（含上下文）。 */
export const BRAIN_API_SESSION_DEFAULT_RETENTION_DAYS = 7;

/** 过期会话巡检间隔（ms）。 */
export const BRAIN_API_SESSION_PURGE_INTERVAL_MS = 60 * 60_000;

// ─── brain 原生工具（read_web / file_read / file_write；native-tools.ts） ───

/** read_web 请求超时（ms）。 */
export const READ_WEB_TIMEOUT_MS = 15_000;

/** read_web 提取正文的字节上限（与 executor 捕获上限同数量级；超限截断，完整原文不驻留）。 */
export const READ_WEB_TEXT_MAX_BYTES = 65_536;

/** file_read 单次读取字节上限（大文件只读头部并注明截断）。 */
export const FILE_READ_MAX_BYTES = 262_144;

/** file_write 单次写入字节上限（防误写超大内容占满盘）。 */
export const FILE_WRITE_MAX_BYTES = 5_242_880;

/** 记忆提炼产物的 L2 kind（自动进向量索引）。 */
export const MEMORY_KIND_DISTILLED = 'distilled';

/** L1 last_session_brief 的键。 */
export const MEMORY_L1_BRIEF_KEY = 'brief';

/** 大脑候选规则经 AgentBus 通知的 topic（规则闸页订阅）。 */
export const BUS_TOPIC_RULES = 'rules';

/** 大脑候选规则默认优先级 / 冷却（人启用后可在规则闸页调整）。 */
export const BRAIN_RULE_DEFAULT_PRIORITY = 1;
export const BRAIN_RULE_DEFAULT_COOLDOWN_MS = 60_000;

// ─── 内容块（大段代码 / 文件编辑 / 超长正文的「存储块 + 展示卡」；content-block.ts） ───

/** 单块正文字节上限（超限只存头部并标 truncated——存储块是展示物，不是归档库）。 */
export const CONTENT_BLOCK_MAX_BYTES = 256 * 1024;

/** 单会话内容块存量护栏（超上限删最旧）。 */
export const CONTENT_BLOCK_MAX_PER_SESSION = 200;

/** 卡片标题字符上限。 */
export const CONTENT_BLOCK_MAX_TITLE_CHARS = 120;

/**
 * 自动兜底登记门槛（字节）：白名单工具的结果超过此长度且模型没主动登记时，
 * 服务端补一刀登记成卡片。定在 2048B（回填上限）的 4 倍——低于它的内容
 * 本来就能进结论口播，不值得占一张卡。
 */
export const CONTENT_AUTO_BLOCK_MIN_BYTES = 8 * 1024;

/**
 * 回填提示内联正文门槛（字节）：块正文小于此值时，回填提示直接把正文一并给前台模型
 * （它可选择口述或调 show_card 展示）；大于等于只给元信息，正文留服务端不进模型上下文。
 * 定在 512B——一小段可读的短代码/短文，塞进结论尾巴不至于撑破回填 2048B 红线。
 */
export const CONTENT_INLINE_MAX_BYTES = 512;

/**
 * 随结论自动展示的内容块上限：一个任务登记了很多块时只展示最新的这几块（界面别被刷屏；其余仍可按 tool_call_id 反查 / 前台按需调出）。
 */
export const CONTENT_BLOCK_AUTO_SHOW_MAX = 6;

/**
 * 「内容卡片随结论自动展示」开关所在的配置键（会话接入 interaction 配置面，默认开）。
 * brain 的 publish_content_block 按它调整返回措辞（开：结论里可以说「详细内容在屏幕上」；关：由前台决定、别说已经在屏幕上）。
 */
export const CONTENT_BLOCK_AUTO_SHOW_CONFIG = { namespace: 'interaction', key: 'contentBlockAutoShow' } as const;

// ─── cron 定时中心（触发产物走 AgentBus；调度绝对时间对齐防漂移） ───

/** 定时任务触发事件总线 topic。 */
export const BUS_TOPIC_CRON = 'cron';

/** 定时触发指标 kind（value = 触发延迟 ms：实际触发时刻 − 计划槽位时刻）。 */
export const METRIC_KIND_CRON_FIRED = 'cron_fired';

/** 单次臂定时上限（ms）：即使 nextRun 很远也定期醒来对账（防 setTimeout 溢出/时钟调整）。 */
export const CRON_MAX_TIMER_DELAY_MS = 60_000;

/** 单个任务一次补算扫描 cron 槽位的迭代上限（防长停机后 nextRun 循环失控）。 */
export const CRON_CATCHUP_SCAN_LIMIT = 10_000;

// ─── toolflow 组合工具流中心（DAG 编排；节点结果走 AgentBus） ───

/** 工具流节点/收尾事件总线 topic。 */
export const BUS_TOPIC_TOOLFLOW = 'toolflow';

/** 未显式给 taskId 时，工具流节点执行的归属任务 ID 前缀。 */
export const TOOLFLOW_TASK_PREFIX = 'flow';

// ─── tool-registry 热注册（fs.watch tools/dynamic → zod 校验 → 状态机 → 大脑工具面） ───

/** 动态工具目录默认位置（monorepo 根 tools/dynamic/<name>/manifest.json；CPM_DYNAMIC_TOOLS_DIR 覆盖）。 */
export const DYNAMIC_TOOLS_DIR = envPath('CPM_DYNAMIC_TOOLS_DIR') ?? path.resolve(resolveWorkspaceRoot(), 'tools/dynamic');

/** fs.watch 事件去抖窗口（ms）：编辑器多次写盘合并为一次重扫。 */
export const TOOL_REGISTRY_DEBOUNCE_MS = 500;

/** node 类动态工具（spawn node entry.mjs）单次执行超时（ms）。 */
export const DYNAMIC_TOOL_TIMEOUT_MS = 30_000;

// ─── perception 感知插件（§4 G2：KWS 唤醒词 + SCRFD/ArcFace 人脸；选型 2026-08-31） ───

/** 感知模型目录默认位置（<数据根>/models/，scripts/download-models.mjs 落 monorepo 根 data/models）。 */
export const PERCEPTION_MODELS_DIR = path.join(DEFAULT_DATA_DIR, 'models');

/** 感知事件总线 topic（命中事实广播给大小脑上下文，防裂脑，§4 G3）。 */
export const BUS_TOPIC_PERCEPTION = 'perception';

/** G3 speak 反射弧的小脑通道 topic：订阅方以 input.standalone 形态注入小脑 unit 流。 */
export const BUS_TOPIC_CEREBELLUM_STANDALONE = 'cerebellum.standalone';

/** 感知事件进 G1 的默认优先级（高优：唤醒词/人脸都是时间敏感信号）。 */
export const PERCEPTION_EVENT_PRIORITY = 2;

/** 感知侧 metrics kind（协议层 METRIC_KIND 之外的本地扩展，与 cron_fired 同模式）。 */
export const METRIC_KIND_PERCEPTION_EVENT = 'perception_event';
export const METRIC_KIND_REFLEX_ACTION = 'reflex_action_ms';

/** 音频采样率（感知通道输入：交互端上行 PCM16 16kHz mono 的旁路副本）。 */
export const PERCEPTION_SAMPLE_RATE = 16_000;

/** 人脸匹配阈值默认值（≥hit 命中 / <reject 拒绝 / 中间弃权）。 */
export const FACE_DEFAULT_HIT_THRESHOLD = 0.45;
export const FACE_DEFAULT_REJECT_THRESHOLD = 0.3;

/** 人脸迟滞默认参数：连续 N 帧命中 fire / M 帧未见清除 / 每人冷却。 */
export const FACE_DEFAULT_HIT_FRAMES = 2;
export const FACE_DEFAULT_CLEAR_FRAMES = 5;
export const FACE_DEFAULT_PERSON_COOLDOWN_MS = 60_000;

/** KWS 默认打分参数（远讲实测：漏唤醒比误唤醒更伤体验，取 2.5/0.20）。 */
export const KWS_DEFAULT_KEYWORDS_SCORE = 2.5;
export const KWS_DEFAULT_KEYWORDS_THRESHOLD = 0.2;

/** KWS worker 崩溃自动重启上限（超过即引擎标记失败，等配置变更再试）。 */
export const KWS_WORKER_MAX_RESTARTS = 3;

/** G3 反射弧 action 执行超时默认值（ms，tool/delegate 发起均受此保护）。 */
export const REFLEX_ACTION_TIMEOUT_MS = 10_000;

/** 链路拓扑聚合器：运行时状态巡检周期（ms；状态变化才对外推送）。 */
export const TOPOLOGY_REFRESH_INTERVAL_MS = 5_000;

// ─── recording 对话录音（utterances 表 + data/recordings/ WAV；配置运行时以 namespace 'recording' 为准） ───

/** 音色库文件目录（<数据根>/voices/<sha256>.wav，统一 16 kHz 单声道 PCM16 WAV；元数据在 voices 表，见 plugins/voice-library）。 */
export const VOICES_ROOT = path.join(DEFAULT_DATA_DIR, 'voices');

/** 照片目录（<数据根>/photos/<会话号或 _none>/<id>.jpg；前台 take_photo 拍下的高清照片，元数据在 photos 表，见 plugins/photo-album）。 */
export const PHOTOS_ROOT = path.join(DEFAULT_DATA_DIR, 'photos');

/** 录音文件根目录（<数据根>/recordings/<sessionId>/<uttId>.wav）。 */
export const RECORDINGS_ROOT = path.join(DEFAULT_DATA_DIR, 'recordings');

/** 用户侧能量 VAD 默认阈值（dBFS；≥阈值判有声）。 */
export const RECORDING_DEFAULT_VAD_THRESHOLD_DB = -45;

/** VAD 开段：连续有声 ≥ 此时长（ms）。 */
export const RECORDING_DEFAULT_VAD_OPEN_MS = 500;

/** VAD 收段：连续静音 ≥ 此时长（ms）。 */
export const RECORDING_DEFAULT_VAD_CLOSE_MS = 800;

/** recordings 总量环形保留上限（MB；超限删最旧会话目录+行）。 */
export const RECORDING_DEFAULT_MAX_TOTAL_MB = 500;

/** WAV 头字节数（PCM16 RIFF 头，保留量估算用）。 */
export const WAV_HEADER_BYTES = 44;

// ─── asr 语音转写插件（OpenAI-compatible /audio/transcriptions） ───

/** ASR API key 兜底环境变量名（优先配置中心 asr.apiKey）。 */
export const ENV_ASR_API_KEY = 'ASR_API_KEY';

/**
 * 本机转写模型根目录覆盖（缺省 <数据根>/models/asr）。可以指向只读的共享目录——例如受管沙盒组件制品里随包的模型
 * （CFS 只读挂载，所有沙盒共用一份、谁都不用下）；silero VAD 放在它的上一级（<根>/../silero_vad.onnx）。
 * 判定「已安装」只核对文件大小、加载时校验 SHA256，都不写目录；只读目录上的「下载 / 删除」会如实报错。
 */
export const ENV_ASR_MODELS_DIR = 'CPM_ASR_MODELS_DIR';

/** 本机转写模型根目录：CPM_ASR_MODELS_DIR 优先，否则 <数据根>/models/asr。 */
export function asrModelsRoot(): string {
  return envPath(ENV_ASR_MODELS_DIR) ?? path.join(PERCEPTION_MODELS_DIR, 'asr');
}

/** 单次转写请求超时（ms）。 */
export const ASR_TIMEOUT_MS = 30_000;

// ─── 任务过程持久化（brain_task_events / session_transcript；v25） ───

/** 任务事件落库内容上限（UTF-8 字节）：库内保留比内存环（2000 字符）更全的版本，供回放。 */
export const BRAIN_TASK_EVENT_CONTENT_MAX_BYTES = 8_192;

/** tool_call 事件里参数 JSON 的截断上限（字符）。 */
export const BRAIN_TASK_EVENT_TOOL_ARGS_MAX_CHARS = 2_048;

/** 单任务事件保留上限（保留期清理时超出部分删最旧的）。 */
export const BRAIN_TASK_EVENTS_PER_TASK_MAX = 2_000;

/** 任务事件 / 会话转写保留天数默认值（brain.eventRetentionDays）。 */
export const BRAIN_EVENT_RETENTION_DEFAULT_DAYS = 30;

/** 读路径从库回落时单次最多返回的事件条数（messages(after) / 回放接口共用上限）。 */
export const BRAIN_TASK_EVENTS_READ_MAX = 1_000;

/** 保留期清理：每日一次；遇到进行中的语音会话 / 后台任务时推迟重试的间隔。 */
export const PERSIST_RETENTION_INTERVAL_MS = 24 * 60 * 60_000;
export const PERSIST_RETENTION_RETRY_MS = 10 * 60_000;

/** 保留期清理单批删除行数与单轮时间预算（ms）：分批删、超预算让出事件循环下次再续。 */
export const PERSIST_RETENTION_BATCH_ROWS = 2_000;
export const PERSIST_RETENTION_BUDGET_MS = 200;

/**
 * 连续忙满这么久（常驻语音会话 / 后台任务一直在跑）仍不清理会让库无界增长：
 * 改用低预算分拍清理（单拍 ≤20ms、每批 500 行），每秒一拍直到删完，不和音频时钟抢。
 */
export const PERSIST_RETENTION_FORCE_AFTER_MS = 24 * 60 * 60_000;
export const PERSIST_RETENTION_LOW_BUDGET_MS = 20;
export const PERSIST_RETENTION_LOW_BATCH_ROWS = 500;

/** 会话转写：单段累计超过此字符数提前落一行（防无边界的长口播 / 长思考撑爆内存）。 */
export const TRANSCRIPT_SEGMENT_MAX_CHARS = 16_000;

/** 会话转写：相邻两次语音识别结果间隔超过此值（ms）视为两段话，不再合并。 */
export const TRANSCRIPT_ASR_MERGE_GAP_MS = 10_000;
