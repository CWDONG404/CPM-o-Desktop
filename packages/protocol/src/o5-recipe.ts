/**
 * 部署原生配方（2026-09-02 排障定案）：MiniCPM-o-Demo 系网关部署会在 HTTP 面自报正确配方
 * —— GET {expose}/api/agent_tools_v2/defaults 回 default_system.segments（壳文本 + ref 音频段 +
 * 任务提示词）、default_tts_prompt_audio、checkpoint_profile_id；GET /api/fc_board/defaults 回
 * FC profile 与 unit 预算。壳/ref 音频与 checkpoint 训练线不匹配时模型全程 listen 永不开口
 * （症状：unit 四件套正常但零口播），照抄自报配方即通。
 *
 * core 侧 o5-adapter 拉取解析、admin-server POST /o5/native-recipe、admin-web 预览确认写入
 * 共用这一组类型。
 */

/** agent_tools_v2/defaults 解析结果（三件套可写回 o5-adapter 配置；taskPrompt 仅预览参考）。 */
export interface O5NativeRecipe {
  /** 壳文本段（segments 里最后一个 text 段之前的全部 text 段）→ 写回 systemSegments。 */
  shellSegments: string[];
  /** SYS-ALIGN 参考音频（audio 段 file_path，部署服务器上的路径）→ 写回 systemRefAudioPath。 */
  systemRefAudioPath: string;
  /** TTS prompt 音频（default_tts_prompt_audio）→ 写回 ttsPromptAudioPath。 */
  ttsPromptAudioPath: string;
  /** checkpoint 训练线标识（仅展示核对，不入配置）。 */
  checkpointProfileId: string;
  /** segments 最后一个 text 段（部署默认任务提示词）——CPM-o Desktop 每会话自组任务词，仅预览参考。 */
  taskPrompt: string;
  /** 部署默认工具面的函数名（default_system.tools[].function.name）。 */
  toolNames: string[];
  /**
   * 由工具面推断的委派训练分布（红线 §14.10：运行时语义必须匹配 checkpoint 训练分布）：
   * - control_send：工具面含 delegation_control，提示与当前单工具投信协议的兼容风险；
   * - delegate_only：只有 delegate_task 类工具，仍需核对是否支持 message + 同会话追加语义；
   * - no_delegation：工具面无委派工具（该部署不是委派型 checkpoint）；
   * - unknown：未报工具面。
   */
  delegationDistribution: 'control_send' | 'delegate_only' | 'no_delegation' | 'unknown';
  /** 对推断结果的一句话兼容性说明（展示用，不自动写配置）。 */
  delegationHint: string;
}

/** fc_board/defaults 解析结果（FC profile 与 unit 预算，仅供人工判断训练线，不写回配置）。 */
export interface O5FcBoardDefaults {
  /** fc_board 自报的 checkpoint 训练线标识（缺失为空串）。 */
  checkpointProfileId: string;
  /** 原样 JSON（FC profile 与 unit 预算）。 */
  raw: unknown;
}

/**
 * Realtime API v4 部署（semantic-v4 方言；端点形如 /e/<端点名>/v1/realtime）的 GET <端点>/v1/info 自报
 * （无鉴权）：checkpoint profile / SDK / checkpoint 文件 / 会话默认值 / worker 空闲数。
 * 壳文本与参考音频 /v1/info 不报——这两样去配方目录或 Demo 预设拿。仅供核对；部署自报来源
 * 只据此写回方言、checkpointProfileId 留空（跟随部署）与 nonSpokenScheduling。
 */
export interface O5V4DeploymentInfo {
  /** 实际读取的地址（<端点>/v1/info）。 */
  infoUrl: string;
  /** 端点名（部署自报，如 `demo-128k-300step`；未报为空串）。 */
  endpoint: string;
  /** 部署声明的协议版本（v4 部署为 '4'；未报为空串）。 */
  protocolVersion: string;
  /** 部署给的 WS 路径（如 /e/<端点名>/v1/realtime?mode=audio；未报为空串）。 */
  realtimePath: string;
  /** checkpoint 训练线（models[0].model.profile_id；同一端点挂多个模型时只按第一个解读）。 */
  profileId: string;
  /** 模型家族（如 o5）。 */
  modelFamily: string;
  /** 部署方式（如 tp2）。 */
  deploymentMode: string;
  /** 部署侧 SDK 版本。 */
  sdkVersion: string;
  /** checkpoint 文件（部署服务器上的路径，仅用来核对训练线）。 */
  ptPath: string;
  /** 会话默认值（session.init 不带对应字段时部署按它跑）。 */
  sessionDefaults: {
    /** FC unit 资源策略（原样）。 */
    unitPolicy?: Record<string, unknown>;
    /** non-spoken 调度（latency / quality）。 */
    nonSpokenScheduling?: string;
    /** TTS pad 协议（如 revised）。 */
    ttsPadProtocol?: string;
  };
  /** worker：空闲数 / 总数 / 排队长度（未报为 0）。 */
  workers: { available: number; total: number; queueLength: number };
  /** 原样 JSON（界面折叠展示）。 */
  raw: unknown;
}

/** 读 v4 /v1/info 失败的分类（部署自报来源据此给失败码；界面不直接展示）。 */
export interface O5V4InfoFailure {
  /** network=连不上；tls=证书校验没过；timeout=超时；http=状态码不是 200；not-json=不是 JSON；shape=JSON 结构不认识。 */
  kind: 'network' | 'tls' | 'timeout' | 'http' | 'not-json' | 'shape';
  /** 读取地址（<端点>/v1/info）。 */
  url: string;
  /** kind=http 时的状态码。 */
  status?: number;
  /** 一句话原因（网络错误码 / 状态码 / 缺哪些字段）。 */
  detail: string;
}

/** POST /o5/native-recipe 结果（拉不到不抛错：ok=false + 指路 detail，同 ConfigCheckResult 纪律）。 */
export interface O5NativeRecipeResult {
  /** 至少一个 defaults 端点（v4 部署：/v1/info）拉到并解析成功。 */
  ok: boolean;
  /** 由 backendWsUrl 推导的 expose HTTP 基址（URL 非法时为空串）。 */
  baseUrl: string;
  /** 一句话结果：成功=配方摘要；失败=该部署无 defaults 面/怎么办（指路不抒情）。 */
  detail: string;
  fetchedAt: number;
  /** agent_tools_v2/defaults 解析结果（404/不可达/形状不认识时缺席）。 */
  recipe?: O5NativeRecipe;
  /** fc_board/defaults 解析结果（recipe 缺席时也可能在场——展示 profile 供人工判断）。 */
  fcBoard?: O5FcBoardDefaults;
  /** 两个端点都在连接层就失败（部署不在线 / 地址不对 / 网络不通），不是「没有自报面」。 */
  unreachable?: boolean;
  /** agent_tools_v2/defaults 的 HTTP 状态码（非 200 时在场，如 500 / 404）。 */
  agentToolsStatus?: number;
  /** v4 部署：GET <端点>/v1/info 自报（v4 部署才有；此时 recipe / fcBoard 缺席）。 */
  v4Info?: O5V4DeploymentInfo;
  /** v4 部署：读 /v1/info 失败的分类（按 v4 读取且没拿到 v4Info 时在场）。 */
  v4InfoFailure?: O5V4InfoFailure;
}



// ─────────────────────────────────────────────────────────────
// 原生配方多来源（2026-10-02）：「拉取原生配方」先选来源、再选配方，预览后按组写入。
// 来源 = o5-adapter.recipeSources 配置列表；内置三种类型：自定义 URL（JSON 目录）/ 部署自报 / 随包内置目录。
// 类型是可扩展的：core 侧按 type 注册适配器，下游自带的来源类型随适配器一起加进这个联合。
// ─────────────────────────────────────────────────────────────

/**
 * 配方来源类型（**开放**：core 侧按 type 注册适配器，自带来源的适配器用自己的 type 字符串）。
 * 内置只有 url / deployment / builtin 三种（builtin = 随应用分发的那份目录，不联网、永远可用，当兜底）；
 * 联合里列出它们只为编辑器补全，任何字符串都是合法取值——
 * 装了对应适配器才解析得了，没装的条目照样保留在配置里（界面标成「该来源不可用」），不会被整组拒绝。
 */
export type O5RecipeSourceType = 'url' | 'deployment' | 'builtin' | (string & {});

/** o5-adapter.recipeSources 的一项（参数按类型取用，其余忽略）。 */
export interface O5RecipeSourceConfig {
  /** 来源编号（列表内唯一，界面下拉框与接口用它指定来源）。 */
  id: string;
  /** 下拉框里显示的名字。 */
  label: string;
  type: O5RecipeSourceType;
  /** 关掉的来源不出现在下拉框里。 */
  enabled: boolean;
  /** 配置中心类来源：服务地址。内置两种来源不用，留给按 type 注册的扩展适配器。 */
  server?: string;
  /** 配置中心类来源：服务编码。 */
  app?: string;
  /** 配置中心类来源：环境。 */
  env?: string;
  /** 配置中心类来源：命名空间。 */
  namespace?: string;
  /** url：配方目录 JSON 的地址（http / https）。 */
  url?: string;
}

/** GET /o5/recipe-sources 的一项：来源 + 当前能不能直接拉（缺地址 / 缺端点 / 设置不合法时 ready=false 并说明）。 */
export interface O5RecipeSourceView extends O5RecipeSourceConfig {
  ready: boolean;
  /** ready=false 的原因（失败码，界面按码出六语文案）。 */
  notReadyCode?: O5RecipeFailureCode;
  /** url 来源的推荐地址（界面「填入」快捷项，如首页静态目录）。 */
  suggestedUrls?: string[];
}

export interface O5RecipeSourcesResult {
  sources: O5RecipeSourceView[];
  /**
   * 默认选中的来源：第一个 ready=true 的来源 → 都没就绪时退到第一个装得了适配器的 → 再退第一条（一条都没有则空串）。
   * 清单顺序即优先顺序，随包内置目录排最后，所以外部来源能用时默认仍然是外部那条。
   */
  defaultSourceId: string;
}

/** 配方目录（静态 JSON 文件 / 部署自报转换后共用这一形状）。 */
export interface O5RecipeCatalog {
  /** 目录格式版本（当前 1）。 */
  version?: number;
  recipes: O5RecipeEntry[];
}

/** 一份配方：values 的键是「<namespace>.<key>」，与设置页字段同名。 */
export interface O5RecipeEntry {
  id: string;
  label: string;
  description?: string;
  /** 默认配方（下拉框排第一、默认选中；多个时取第一个）。 */
  default?: boolean;
  values: Record<string, unknown>;
  notes?: string;
}

/** 写入分组：MiniCPM-o 5.5 配方（o5-adapter.*）/ 提示词（三段默认提示词）/ 路由器（brain-router.*）。 */
export type O5RecipeGroup = 'o5' | 'prompts' | 'router';

/**
 * 预览里一个字段的处理结论：
 * - write：将写入（新值与当前生效值不同）；
 * - same：与当前生效值相同，不用写；
 * - locked-file：该键由配置文件提供（配置文件优先于设置页），不覆盖；
 * - rejected：配方里的这个字段不合法或不允许写（见 rejectCode），拒绝写入。
 */
export type O5RecipeFieldStatus = 'write' | 'same' | 'locked-file' | 'rejected';

/** 拒绝写入的原因。 */
export type O5RecipeRejectCode =
  | 'bad-path' // 键不是「<namespace>.<key>」
  | 'out-of-scope' // 不在三组可写范围（如 brain.endpoint、asr.*）
  | 'unknown-key' // 当前版本没有这个配置项（可能是更新版本才有的字段）
  | 'not-allowed' // 端点 / 凭据 / 来源列表等不允许由配方写入
  | 'secret' // 配方里不许带密钥
  | 'locked' // 训练锁定项（只读）
  | 'invalid'; // 值不合法（类型 / 取值范围不对）

export interface O5RecipeFieldPreview {
  /** 「<namespace>.<key>」。 */
  path: string;
  namespace: string;
  key: string;
  /** 不在三组可写范围的字段没有分组。 */
  group?: O5RecipeGroup;
  /** 字段中文名（注册表 uiHint；界面再按配置字段覆盖层本地化）。 */
  label: string;
  /** 当前生效值（rejected 且键不存在时缺席）。 */
  current?: unknown;
  /** 配方给的值（status=write/same/locked-file 时是校验归一后的值）。 */
  next: unknown;
  status: O5RecipeFieldStatus;
  rejectCode?: O5RecipeRejectCode;
  /** 拒绝 / 锁定的补充说明（服务端原文：zod 报错、配置文件路径等）。 */
  reason?: string;
  /** locked-file：提供该键的配置文件。 */
  sourceFile?: string;
}

/** 拉取后的一份配方（含逐字段预览）。 */
export interface O5RecipePreview {
  id: string;
  label: string;
  description?: string;
  default: boolean;
  notes?: string;
  /** values 的规范化指纹：写入时回传，服务端重拉后比对，不一致说明来源在预览后有更新。 */
  fingerprint: string;
  fields: O5RecipeFieldPreview[];
}

/** 失败码（界面按码出六语文案；服务端 message / nextStep 是中文原文兜底）。 */
export type O5RecipeFailureCode =
  | 'source-unknown'
  | 'missing-url'
  | 'missing-endpoint'
  | 'invalid-config'
  | 'unreachable'
  | 'timeout'
  | 'tls'
  | 'auth'
  | 'forbidden'
  /** 匿名读取被拒：这份目录没开放免密钥读取（配置中心类来源用）。 */
  | 'not-open'
  | 'not-found'
  | 'http-status'
  | 'too-large'
  | 'not-json'
  | 'bad-response'
  | 'empty'
  | 'invalid-catalog'
  | 'no-native-recipe'
  | 'recipe-not-found'
  | 'changed'
  | 'nothing-to-write'
  | 'write-failed';

/** 失败发生在哪一步。 */
export type O5RecipeFailureStep = 'prepare' | 'connect' | 'read' | 'validate' | 'apply';

export interface O5RecipeFailure {
  code: O5RecipeFailureCode;
  step: O5RecipeFailureStep;
  /** 一句话：哪个来源、哪一步、出了什么事（中文，服务端兜底文案）。 */
  message: string;
  /** 下一步怎么办（中文，服务端兜底文案）。 */
  nextStep: string;
  /** 文案参数（HTTP 状态码、主机、地址、上限等）。 */
  params?: {
    status?: number;
    host?: string;
    url?: string;
    endpoint?: string;
    timeoutMs?: number;
    maxBytes?: number;
    /** 配置中心类来源：读取的位置（应用 / 环境 / 命名空间）。 */
    target?: string;
    /** 服务端原始报错（服务端 msg、zod 报错、网络错误码），原样展示。 */
    detail?: string;
  };
}

export interface O5RecipePullRequest {
  sourceId: string;
  /** url 来源：本次使用的地址（缺省用来源配置里的 url）。 */
  url?: string;
}

/** 部署自报来源的附加信息（工具面 / 委派分布推断 / fc_board 原样 JSON / v4 /v1/info 自报，仅展示）。 */
export interface O5RecipeDeploymentInfo {
  baseUrl: string;
  detail: string;
  recipe?: O5NativeRecipe;
  fcBoard?: O5FcBoardDefaults;
  /** v4 部署 /v1/info 自报（profile / SDK / checkpoint 文件 / 会话默认值 / worker 空闲数）。 */
  v4Info?: O5V4DeploymentInfo;
}

/** POST /o5/recipes/pull 结果（拉不到不抛错：ok=false + failure）。 */
export interface O5RecipePullResult {
  ok: boolean;
  sourceId: string;
  sourceLabel: string;
  sourceType: O5RecipeSourceType;
  /** 实际读取的位置（目录 URL / 部署 HTTP 基址）。 */
  location: string;
  fetchedAt: number;
  failure?: O5RecipeFailure;
  /** 默认配方排第一。 */
  recipes: O5RecipePreview[];
  /** 目录里被整体忽略的条目说明（如重复 id）。 */
  warnings: string[];
  deployment?: O5RecipeDeploymentInfo;
}

export interface O5RecipeApplyRequest {
  sourceId: string;
  recipeId: string;
  url?: string;
  /** 勾选写入的分组。 */
  groups: O5RecipeGroup[];
  /** 预览时拿到的指纹（重拉后不一致 → changed，不写）。 */
  fingerprint: string;
}

/** POST /o5/recipes/apply 结果（失败同样 ok=false + failure，不抛错）。 */
export interface O5RecipeApplyResult {
  ok: boolean;
  failure?: O5RecipeFailure;
  /** 实际写入的字段（「<namespace>.<key>」）。 */
  written: string[];
  /** 没写的字段与原因（相同 / 配置文件锁定 / 拒绝 / 未勾选分组）。 */
  skipped: Array<{ path: string; status: O5RecipeFieldStatus | 'unselected'; rejectCode?: O5RecipeRejectCode }>;
  /** 每个写过的 namespace 的新版本号（设置页「版本历史」可回滚）。 */
  versions: Record<string, number>;
}

/** admin-server 面向 o5-adapter 配方拉取的网关（由 @cpmo/core 实现并注入）。 */
export interface O5RecipeGateway {
  /** 按当前 o5-adapter 生效配置拉部署 defaults 自报面（只读探测，不写配置）。 */
  fetchNativeRecipe(): Promise<O5NativeRecipeResult>;
  /** 配方来源列表（o5-adapter.recipeSources + 就绪状态）。 */
  listRecipeSources(): O5RecipeSourcesResult;
  /** 从指定来源拉配方目录并逐字段预览（只读，不写配置）。 */
  pullRecipes(request: O5RecipePullRequest): Promise<O5RecipePullResult>;
  /** 重拉、比对指纹后按勾选分组写入（配置文件锁定 / 不合法的字段跳过）。 */
  applyRecipe(request: O5RecipeApplyRequest): Promise<O5RecipeApplyResult>;
}
