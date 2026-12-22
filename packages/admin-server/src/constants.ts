/**
 * admin-server 常量集中定义。
 */
export const DEFAULT_PORT = 46300;
export const API_PREFIX = '/api/v1';
export const WS_PATH = '/ws';

/** 配置网关未注入（独立起 admin-server 而未接 core）时的提示。 */
export const MSG_CONFIG_NOT_WIRED = 'config gateway not wired (start via core app)';
/** 监控网关未注入时的提示。 */
export const MSG_METRICS_NOT_WIRED = 'metrics gateway not wired (start via core app)';
/** 执行器网关未注入时的提示。 */
export const MSG_EXECUTOR_NOT_WIRED = 'executor gateway not wired (start via core app)';
/** wire 台账网关未注入时的提示。 */
export const MSG_WIRE_NOT_WIRED = 'wire ledger gateway not wired (start via core app)';
/** 交互桥网关未注入时的提示。 */
export const MSG_INTERACTION_NOT_WIRED = 'interaction gateway not wired (start via core app)';
/** 感知网关未注入时的提示。 */
export const MSG_PERCEPTION_NOT_WIRED = 'perception gateway not wired (start via core app)';
/** 语音转写网关未注入时的提示（/asr）。 */
export const MSG_ASR_NOT_WIRED = 'asr gateway not wired (start via core app)';
/** 规则写网关未注入时的提示。 */
export const MSG_RULES_NOT_WIRED = 'rule gateway not wired (start via core app)';
/** 工具管理网关未注入时的提示。 */
export const MSG_TOOL_ADMIN_NOT_WIRED = 'tool admin gateway not wired (start via core app)';
/** cron 网关未注入时的提示。 */
export const MSG_CRON_NOT_WIRED = 'cron gateway not wired (start via core app)';
/** todo 网关未注入时的提示。 */
export const MSG_TODO_NOT_WIRED = 'todo gateway not wired (start via core app)';
export const MSG_CANVAS_NOT_WIRED = 'canvas gateway not wired (start via core app)';
export const MSG_CONTENT_BLOCKS_NOT_WIRED = 'content block gateway not wired (start via core app)';
/** toolflow 网关未注入时的提示。 */
export const MSG_TOOLFLOW_NOT_WIRED = 'toolflow gateway not wired (start via core app)';
/** 链路拓扑网关未注入时的提示。 */
export const MSG_TOPOLOGY_NOT_WIRED = 'topology gateway not wired (start via core app)';
/** brain（委派任务）网关未注入时的提示。 */
export const MSG_BRAIN_NOT_WIRED = 'brain gateway not wired (start via core app)';
/** MCP 网关未接通时 /mcp 路由的 503 文案。 */
export const MSG_MCP_NOT_WIRED = 'mcp gateway not wired (start via core app)';
/** 总线注册中心未接 core。 */
export const MSG_BUS_NOT_WIRED = 'bus registry gateway not wired (start via core app)';
/** 录音网关未注入时的提示（/sessions/:id/utterances 与 /recordings）。 */
export const MSG_RECORDING_NOT_WIRED = 'recording gateway not wired (start via core app)';
/** 端到端回合 trace 网关未注入时的提示（/traces）。 */
export const MSG_TRACES_NOT_WIRED = 'turn trace gateway not wired (start via core app)';
/** 会话导出网关未注入时的提示（/sessions/:id/export）。 */
export const MSG_SESSION_EXPORT_NOT_WIRED = 'session export gateway not wired (start via core app)';
/** 没有装载任何会话推送目标时的提示（/sessions/:id/push；本发行不带推送目标即此形态）。 */
export const MSG_SESSION_PUSH_NOT_WIRED = 'no session push target installed';
/** 会话回放网关未注入时的提示（/sessions/:id/transcript 与 /task-events）。 */
export const MSG_REPLAY_NOT_WIRED = 'session replay gateway not wired (start via core app)';
/** 会话切换与记忆延续网关未注入时的提示（/sessions/:id/rotation、/rotations、/rotation/trigger）。 */
export const MSG_SESSION_ROTATION_NOT_WIRED = 'session rotation gateway not wired (start via core app)';
/** /sessions/:id/rotation* 里 `:id` 的特殊值：当前活跃会话（网关 sessionId 缺省语义）。 */
export const SESSION_ROTATION_CURRENT_ID = 'current';
/** GET /tasks 翻页（带 before/limit 时）每页上限。 */
export const TASKS_PAGE_MAX_LIMIT = 200;

export const MSG_MEMORY_NOT_WIRED = 'memory gateway not wired (start via core app)';
/** O5 部署原生配方网关未注入时的提示（/o5/native-recipe）。 */
export const MSG_O5_RECIPE_NOT_WIRED = 'o5 recipe gateway not wired (start via core app)';
export const HTTP_SERVICE_UNAVAILABLE = 503;
export const HTTP_BAD_REQUEST = 400;
export const HTTP_UNAUTHORIZED = 401;
export const HTTP_FORBIDDEN = 403;
export const HTTP_NOT_FOUND = 404;
/** 语义冲突（如任务收尾中拒收追加指令：请求合法但当前状态下无法生效）。 */
export const HTTP_CONFLICT = 409;
/** 上游（外部服务）侧失败：鉴权被拒/不可达/格式被拒。 */
export const HTTP_BAD_GATEWAY = 502;

/** WS 实时推送消息类型（管理界面据 type 分流）。 */
export const WS_MSG_HELLO = 'hello';
export const WS_MSG_METRIC_EVENT = 'metrics.event';
/** 链路拓扑快照推送（状态变化才推；全量快照）。 */
export const WS_MSG_TOPOLOGY_UPDATE = 'topology.update';
/** JSON 请求体上限：人脸注册 3 张 base64 照片（前端已压到 ≤1024px）；express 默认 100kb 会 413。 */
export const JSON_BODY_LIMIT = '20mb';
/** 授权 / 提问事件（opened/closed）推送帧类型。 */
export const WS_MSG_PROMPT_EVENT = 'prompt.event';
/** 交互画布事件（canvas 中心 shown/updated/removed/template.*；data=CanvasCenterEvent）。 */
export const WS_MSG_CANVAS_EVENT = 'canvas.event';
/** 子智能体运行生命周期事件（queued / started / progress / waiting / finished；data=AgentRunEvent；与 @cpmo/protocol WS_MSG_AGENT_RUN_EVENT 同值）。 */
export const WS_MSG_AGENT_RUN_EVENT = 'agent_run.event';

/** /metrics 查询参数上限（防误传大数拖垮查询）。 */
export const METRICS_QUERY_MAX_LIMIT = 1_000;
export const METRICS_QUERY_MAX_WINDOW_MS = 7 * 86_400_000;

/** /traces 查询条数上限（每条带整棵 span 树，上限收紧）。 */
export const TRACES_QUERY_MAX_LIMIT = 200;

/** /executor/runs 查询条数上限。 */
export const EXECUTOR_QUERY_MAX_LIMIT = 500;

/** /wire/events 默认与上限条数。 */
export const WIRE_EVENTS_DEFAULT_LIMIT = 200;
export const WIRE_EVENTS_MAX_LIMIT = 2_000;
/** /wire/sessions 条数上限。 */
export const WIRE_SESSIONS_MAX_LIMIT = 500;

/** /sessions 查询条数上限。 */
export const SESSIONS_QUERY_MAX_LIMIT = 200;

/** GET /memory/search 单次 topK 上限。 */
export const MEMORY_SEARCH_MAX_TOP_K = 50;

/** 交互会话（浏览器侧 /ws/interaction 连接）在 wire 台账中的 sessionId 前缀。 */
export const INTERACTION_WIRE_SESSION_PREFIX = 'interaction';

/**
 * 会话开始前钩子（session-bridge beforeSessionStart，如账户模型池 Auto 解析）的等待上限：超了照常把 session.start 交给回路
 * （沿用现有配置），钩子收到中止信号、不应再写配置。
 */
export const SESSION_START_HOOK_TIMEOUT_MS = 4_000;

/** 交互桥未接入（独立起 admin-server 而未接 core）时，会话开始即如实报错的文案。 */
export const MSG_INTERACTION_UNAVAILABLE = '语音会话服务未接入：admin-server 未随 core 启动，无法建立语音会话。';

/** kernel-serve 模式（CPMO_MODE=kernel-serve）：cpmrt serve 的 WS 地址（如 ws://127.0.0.1:8090）。 */
export const ENV_KERNEL_SERVE_WS = 'CPM_KERNEL_SERVE_WS';
/** 混合模式（CPMO_MODE=hybrid）：REST 管理面仍由 core 全量提供，/ws/interaction 交互面改经 cpmrt（CPM_KERNEL_SERVE_WS）。 */
export const HYBRID_MODE = 'hybrid';
/** 仪表盘依赖的 core 网关（brain / memory / rules / interaction）未注入时的提示。 */
export const MSG_DASHBOARD_NOT_WIRED = 'dashboard needs core gateways (start via core app)';

/**
 * 会话外感知通道 /ws/perception（perception-feed.ts，桌宠「喊名字开始对话」docs/desktop-pet.md §11）：
 * 武装期间多久复查一次唤醒词引擎还在不在跑（配置被关 / worker 失败降级时通知桌宠放掉麦克风，不让指示灯白亮）。
 */
export const PERCEPTION_FEED_STATUS_POLL_MS = 10_000;
/** 单帧上限：一块 2048 样本 PCM16 = 4KB，0.5s = 16KB，留足余量；超限 ws 库直接断开（防本机误用灌大帧）。 */
export const PERCEPTION_FEED_MAX_PAYLOAD_BYTES = 64 * 1024;
/** 没武装（armed=false）时发完原因帧后关闭连接的关闭码（正常关闭）。 */
export const PERCEPTION_FEED_CLOSE_NORMAL = 1000;
