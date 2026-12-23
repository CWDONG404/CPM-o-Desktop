/**
 * 发车前体检（发车前把关键能力逐项过一遍红绿灯）。
 *
 * GET /api/v1/health/precheck → ApiResponse<{ items: HealthPrecheckItem[] }>
 * item = { key, label, status: 'ok'|'warn'|'fail', detail, action?, off? }
 * （契约与 admin-web 就绪清单 / 设置页体检栏消费端对齐，见 apps/admin-web/src/types/api.ts HealthPrecheckResult。）
 * 每项带 action{label,href}（设置页深链，界面把整行做成可点击）；「配置关闭」而非「缺失」的项另带 off=true。
 * 文案按请求的 Accept-Language 出中文或英文（zh-* → 中文，其它 → 英文；没带头 → 中文），key / href 与语言无关。
 *
 * 检查项（顺序即展示顺序）：
 * 1. sqlite      —— 库文件可写（未创建时看目录可写，warn）
 * 2. config-seed —— 配置中心 seed 完整（核心 namespace 全部注册且已落库）
 * 3. o5-adapter  —— 语音模型端点已配置（backendWsUrl + 方言；留空 = 未配置 → fail）；semantic-v4 另查两个参考音频能读出来
 *                   （builtin: 随包文件存在、本机文件存在且是 WAV，读法与开会话同一份 core init-audio），读不出来 → fail；
 *                   semantic-v3 填了 builtin:（v3 要部署服务器路径）→ fail
 * 4. brain       —— 任务模型端点 + API Key（配置中心 brain.apiKey 或环境变量 BRAIN_API_KEY 其一即 ok；
 *                   都缺 → fail：后台任务会直接失败并提示未配置，没有任何替身回复）
 * 5. executor    —— 子智能体 CLI（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）：逐个检测可执行文件 + 版本
 *                   （--version 带超时、缓存 60s），列出各档位实际运行模式；经 AgentRunnerGateway（缺席时按配置粗查 PATH）。
 *                   默认走 ACP 的 claude / codex 看钉版本适配器是否已缓存：没缓存 → warn（首次运行要联网下载，提示去「预热适配器」）
 * 6. embedding   —— 记忆语义召回：默认本机方式看模型是否已下载 / 下载进度 / 引擎状态（经 SearchEmbeddingGateway；模型不自动下载，
 *                   没下载 = FTS-only → warn 带「下载模型」入口，不拦发车）；外部方式看端点 + API Key（配置中心 search.embeddingApiKey
 *                   或环境变量 EMBEDDING_API_KEY 其一即 ok；都缺 FTS-only → warn）
 * 7. asr         —— 语音转写（默认开启；用户关掉 = ok 说明 + off）；按转写方式分：本机自启看模型是否下载 / 自动下载进度与失败原因 /
 *                   识别线程是否失败（经 AsrGateway），外部服务看端点 / Key / 最近一次转写失败（时间 + 原因 + 是否已回退本机）；
 *                   有问题 → warn，转写降级 text_source=none 不拦发车
 * 8. speaker-lock —— 声纹锁：mode=off（默认）/ 插件停用 / 网关缺席时不出这一项；开着（只观察 / 拦截）时看是否真的在生效：
 *                   模型下载中 / 下载失败 / 未下载 / 体积不符 / 引擎加载失败 → warn（静默降级为不拦截，不拦发车），生效 → ok
 * 9. perception-kws / perception-face —— G2 感知两引擎（运行中 ok；关闭/模型缺失降级 warn，不拦发车）；
 *    KWS 运行中时说明桌宠「喊名字开始对话」（pet.wakeToTalk，默认关）开没开，关着时处置入口深链到该开关
 * 10. data-dir   —— data/ 目录磁盘可写（实写探测文件验证）
 * （calculate 项排在 data-dir 前）calculate —— 计算器（前台 calculate 与后台共用的独立 Python worker）：读任务模型工具表里
 *     calculate 的可用性（体检先起一次 `worker --probe` 自检：解释器找不到 / macOS 安装桩 / Python <3.9 / 自检题算错 → warn，
 *     只影响计算、不拦发车）；前后台开关都关 → ok + off；没接工具表时不出这一项。
 * 11. prompt-freshness —— 存着的提示词可能已过期（brain.systemPrompt / interaction.taskPrompt / interaction.delegationContract）：
 *     写死了某次会话的运行时上下文（[会话运行时上下文] 块、session_id=sess_…、current_time_iso=…）、引用了当前工具表里
 *     已经没有的工具（serp_search 等），或沿用了旧版默认里已改掉的规则（「客观事实一律委派后台」「取当前时间用 cron_schedule」）、
 *     整段就是旧版默认文本 → warn「建议恢复默认」，附 prompts 明细（界面按字段出六语提醒、跳到对应设置项）。
 *     规则只有一份（@cpmo/protocol prompt-freshness.ts），sqlite v28 迁移用同一份把库里命中的值换成当前默认；
 *     体检本身只检测和提醒，不改值（迁移之后再存进来的过期值、或配置文件提供的值仍会在这里提醒）；等于默认值的不算。
 *
 * 体检是只读旁路：任何单项探测抛错折叠为该项 fail，绝不 500。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Router } from 'express';
import {
  PROMPT_FRESHNESS_FIELDS,
  ok,
  stalePromptReasons,
  type AgentCliStatus,
  type AgentRunnerGateway,
  type ConfigGateway,
  type ConfigNamespaceDescriptor,
  type VoiceLibraryGateway,
  type AsrGateway,
  type AsrRemoteFailureKind,
  type AsrStatus,
  type BrainToolAvailability,
  type BrainToolInfo,
  type LegacyPromptRuleId,
  type PerceptionEngineStatus,
  type PerceptionGateway,
  type SearchEmbeddingGateway,
  type SpeakerLockGateway,
  type SpeakerLockMode,
  type StalePromptReason,
} from '@cpmo/protocol';
import { isDesktopEnv } from './app-info';

// 过期规则只有一份（@cpmo/protocol prompt-freshness.ts，与 sqlite v28 迁移同源）；这里转出旧名字，调用方不用改
export { PROMPT_FRESHNESS_FIELDS, RETIRED_TOOL_NAMES, stalePromptReasons } from '@cpmo/protocol';
export type { LegacyPromptRuleId, StalePromptReason } from '@cpmo/protocol';

export type HealthPrecheckStatus = 'ok' | 'warn' | 'fail';

/** 体检项的一键处置入口：界面把整行做成可点击，落到设置页深链（/settings?ns=…&field=… / ?g=… / ?page=…）。 */
export interface HealthPrecheckAction {
  label: string;
  href: string;
}

export interface HealthPrecheckItem {
  key: string;
  label: string;
  status: HealthPrecheckStatus;
  detail: string;
  /** 处置入口（ok 项也带，方便直达对应配置面）。 */
  action?: HealthPrecheckAction;
  /**
   * 该能力当前是「配置关闭」而非「配置缺失」（ASR 未启用、唤醒词 / 人脸检测关闭）：
   * status 仍按能否发车给（ok / warn），界面据此按「未开启」呈现、action 文案为「去开启」。
   */
  off?: boolean;
  /** executor 项专用：各子智能体 CLI 的检测明细（界面逐个列出；缺席 = 未接子智能体网关）。 */
  agents?: AgentCliStatus[];
  /** prompt-freshness 项专用：可能过期的提示词字段与原因（界面据此出提醒、跳到对应设置项）。 */
  prompts?: StalePromptFinding[];
}

export interface StalePromptFinding {
  namespace: string;
  key: string;
  /** 字段名（服务端按 Accept-Language 中 / 英；界面按 namespace.key 查自己的文案包）。 */
  label: string;
  reasons: StalePromptReason[];
  /** 值由配置文件提供（设置页只读，要去改配置文件）。 */
  fromFile?: boolean;
}

/** 体检文案语言（服务端目前只有中英两套；界面其它语言回落英文）。 */
export type PrecheckLang = 'zh' | 'en';

/** Accept-Language → 体检文案语言：首个标签 zh-* 取中文，其它取英文；没带头保持中文（旧客户端行为）。 */
export function pickPrecheckLang(acceptLanguage: string | undefined): PrecheckLang {
  if (acceptLanguage === undefined || acceptLanguage.trim() === '') return 'zh';
  const first = acceptLanguage.split(',')[0]?.trim().toLowerCase() ?? '';
  return first.startsWith('zh') ? 'zh' : 'en';
}

/** 设置页深链：模块（可带定位字段）/ 分组。契约见 apps/admin-web SettingsPage 头注释。 */
function settingsLink(namespace: string, field?: string): string {
  return `/settings?ns=${encodeURIComponent(namespace)}${field !== undefined ? `&field=${encodeURIComponent(field)}` : ''}`;
}
const LINK_ABOUT = '/settings?g=about';
const LINK_TOPOLOGY = '/settings?page=topology';
/** 能力页（工具管理）：calculate 的可用性与前后台开关都在这里。 */
const LINK_CAPABILITIES = '/capabilities';

interface PrecheckText {
  labels: {
    o5Standalone: string;
    sqlite: string;
    configSeed: string;
    o5: string;
    brain: string;
    executor: string;
    embedding: string;
    asr: string;
    speakerLock: string;
    kws: string;
    face: string;
    dataDir: string;
    calculate: string;
    promptFresh: string;
    promptStale: string;
    probeError: string;
  };
  actions: {
    goSettings: string;
    goEnable: string;
    viewConfig: string;
    fillApiKey: string;
    fillTtsPrompt: string;
    /** 参考音频读不出来（v4 本机文件 / v3 填了 builtin:）：落到对应字段。 */
    fixAudio: string;
    fillToken: string;
    viewDataLocation: string;
    viewTopology: string;
    viewModelsDir: string;
    restoreDefault: string;
    downloadModel: string;
    viewProgress: string;
    /** 外部转写失败时：改用本机转写。 */
    switchToLocal: string;
  };
  coreNotWired: string;
  sqlite: { writable: (file: string) => string; notWritable: (file: string) => string; notCreated: (file: string) => string; dirNotWritable: (dir: string) => string };
  configSeed: { missing: (list: string) => string; unseeded: (list: string) => string; ok: (expected: number, total: number) => string };
  o5: {
    unconfigured: string;
    ttsPromptMissing: (wsUrl: string) => string;
    ok: (wsUrl: string, dialect: string) => string;
    /** dialect=gpt-live 且没有 Token（配置中心 backendToken 与环境变量 O5_BACKEND_TOKEN 都空）。 */
    liveTokenMissing: (wsUrl: string) => string;
    liveOk: (wsUrl: string, model: string) => string;
    providerTokenMissing: (wsUrl: string, dialect: string, envNames: string) => string;
    providerOk: (wsUrl: string, dialect: string, model: string) => string;
    /** semantic-v4 生成音频但 TTS Prompt 音频为空（开会话直接报错）。 */
    v4TtsPromptMissing: (wsUrl: string) => string;
    /** 参考音频读不出来：reason 是 core init-audio 的原因原文（中文，带配置键名与改法）。 */
    audioUnusable: (wsUrl: string, dialect: string, reason: string) => string;
    /** semantic-v3 的音频键填了 builtin:。 */
    v3Builtin: (field: string, value: string) => string;
    /** 一个读得出来的参考音频的摘要。 */
    audioSummary: (value: string, seconds: number, converted: boolean) => string;
    v4Ok: (wsUrl: string, audio: string) => string;
    /** 选用的音色（o5-adapter.voice）不在音色库里了 / 文件丢了（开会话会被拒）。 */
    voiceMissing: (wsUrl: string) => string;
    /** 选用的音色的摘要（替换参考音频的那份）。 */
    voiceSummary: (name: string, seconds: number) => string;
    /** standalone 总开关打开但方言不支持：开关形同虚设（warn）。 */
    standaloneUnsupported: (dialect: string) => string;
    /** 方言支持但总开关关着：提示可开（ok + off）。 */
    standaloneAvailable: (dialect: string) => string;
    /** 开关打开且方言支持。 */
    standaloneOk: (dialect: string) => string;
  };
  brain: { noEndpoint: string; noKey: (endpoint: string) => string; ok: (endpoint: string, model: string, keySource: string) => string };
  keySource: { config: string; env: string };
  executor: {
    noProfiles: string;
    defaultMissing: (missing: string) => string;
    partial: (found: string, missing: string) => string;
    ok: (found: string) => string;
    modes: Record<AgentCliStatus['mode'], string>;
    notInstalled: string;
    /** 一个档位的摘要：名字（展示名 版本 · 实际模式）。 */
    item: (name: string, label: string, mode: string) => string;
    /** 未启用后缀。 */
    offSuffix: string;
    /** 本机检测清单（含前导分隔符）。 */
    detected: (list: string) => string;
    /** 档位之间的分隔符。 */
    listSep: string;
    /** ACP 适配器标签（版本 + 是否已缓存）。 */
    adapterTag: (version: string, cached: boolean) => string;
    /** 启用中、但适配器还没缓存的档位（含前导分隔符）。 */
    adapterCold: (list: string) => string;
    /** 本机检测清单里「适配器未缓存」的后缀。 */
    notCachedSuffix: string;
  };
  embedding: {
    noEndpoint: string;
    noKey: (field: string, value: string) => string;
    ok: (field: string, value: string, keySource: string) => string;
    /** 本机方式：网关缺席 / 模型未知 / 未下载 / 下载中 / 下载失败 / 引擎失败 / 就绪。 */
    localUnavailable: string;
    localUnknownModel: (model: string) => string;
    localNotDownloaded: (label: string, mb: number) => string;
    localDownloading: (label: string, percent: number) => string;
    localDownloadFailed: (label: string, error: string) => string;
    localEngineFailed: (label: string, detail: string) => string;
    localOk: (label: string, dim: number) => string;
  };
  asr: {
    notRegistered: string;
    off: string;
    noEndpoint: string;
    noKey: (endpoint: string) => string;
    ok: (endpoint: string, model: string, keySource: string) => string;
    /** 外部转写最近一次失败（when = 本地时间，kind = 大类文案，error = 原始报错；fallback = 回退本机情况，含前导分隔符）。 */
    remoteFailed: (when: string, kind: string, error: string, fallback: string) => string;
    remoteKinds: Record<AsrRemoteFailureKind, string>;
    remoteFallbackActive: (count: number) => string;
    remoteFallbackNoModel: string;
    remoteFallbackOff: string;
    localNoGateway: string;
    /** auto=true：会在后台自动下载。 */
    localNotDownloaded: (model: string, sizeMb: number, auto: boolean) => string;
    /** limitedMbps：会话进行中的限速（MB/s），没限速为 undefined。 */
    localDownloading: (model: string, percent: number, source: string | undefined, limitedMbps: number | undefined) => string;
    localDownloadFailed: (model: string, error: string) => string;
    localFailed: (detail: string) => string;
    localReady: (model: string, residentMb: number, loaded: boolean) => string;
  };
  speakerLock: {
    /** 当前模式的显示名（observe / enforce；off 时不出这一项）。 */
    modes: Record<Exclude<SpeakerLockMode, 'off'>, string>;
    ok: (mode: string, label: string) => string;
    downloading: (mode: string, label: string, percent: number) => string;
    downloadFailed: (mode: string, label: string, error: string) => string;
    notDownloaded: (mode: string, label: string, mb: number, auto: boolean) => string;
    customMissing: (mode: string, path: string) => string;
    sizeMismatch: (mode: string, fileBytes: number, sizeBytes: number) => string;
    engineFailed: (mode: string, detail: string) => string;
  };
  perception: {
    noGateway: string;
    running: string;
    /** 唤醒词引擎运行中 + 桌宠「喊名字开始对话」（pet.wakeToTalk）开 / 关（默认关）：说明这台机器上唤醒词实际起什么作用。 */
    runningWakeOn: string;
    runningWakeOff: string;
    off: (detail: string | undefined) => string;
    modelsMissing: (list: string) => string;
    /** 桌面版缺模型：唤醒词 / VAD 随安装包提供（启动时拷进数据目录，见 desktop-bundled seedBundledModels），人脸因许可不随包——不给开发者下载命令。 */
    modelsMissingDesktop: { kws: (list: string) => string; face: (list: string) => string };
    notRunning: string;
  };
  dataDir: { ok: (dir: string) => string; notWritable: (dir: string, error: string) => string };
  calculate: {
    off: string;
    backgroundOff: string;
    backgroundOffSuffix: string;
    missing: string;
    unavailable: (detail: string) => string;
    viewTools: string;
  };
  prompts: {
    ok: string;
    stale: (items: string) => string;
    fields: Record<string, string>;
    runtimeContext: string;
    retiredTools: (tools: string) => string;
    legacyRules: Record<LegacyPromptRuleId, string>;
    fromFile: (text: string) => string;
    itemSep: string;
    reasonSep: string;
    labelSep: string;
    toolSep: string;
  };
}

const TEXT: Record<PrecheckLang, PrecheckText> = {
  zh: {
    labels: {
      sqlite: 'SQLite 数据库',
      configSeed: '配置中心 seed',
      o5: '语音模型（MiniCPM-o 5.5）',
      o5Standalone: '独立文本通道（standalone）',
      brain: '任务模型（后台 Agent）',
      executor: '命令执行 · 子智能体',
      embedding: 'Embedding（记忆检索）',
      asr: '语音转写（ASR）',
      speakerLock: '声纹锁',
      kws: '唤醒词检测（KWS）',
      face: '人脸检测触发',
      dataDir: 'data/ 目录',
      calculate: '计算器（calculate）',
      promptFresh: '已存提示词',
      promptStale: '提示词可能已过期',
      probeError: '体检项异常',
    },
    actions: {
      goSettings: '去设置',
      goEnable: '去开启',
      viewConfig: '看配置',
      fillApiKey: '去填 API Key',
      fillTtsPrompt: '去补 TTS Prompt 音频',
      fixAudio: '去改参考音频',
      fillToken: '去填 Token',
      viewDataLocation: '看数据位置',
      viewTopology: '看链路拓扑',
      viewModelsDir: '看模型目录',
      restoreDefault: '去恢复默认',
      downloadModel: '下载模型',
      viewProgress: '看下载进度',
      switchToLocal: '改用本机',
    },
    coreNotWired: '未接入配置中心网关（经 core 启动 admin-server 后可用）',
    sqlite: {
      writable: (file) => `${file} 可写`,
      notWritable: (file) => `${file} 存在但不可写，检查文件权限`,
      notCreated: (file) => `库文件尚未创建（core 首次启动时生成于 ${file}）`,
      dirNotWritable: (dir) => `库目录不可写：${dir}`,
    },
    configSeed: {
      missing: (list) => `namespace 未注册：${list}（对应插件未装载）`,
      unseeded: (list) => `默认值未落库：${list}（重启 core 触发 seed）`,
      ok: (expected, total) => `${expected} 个核心 namespace 全部注册且已落库（共 ${total} 个）`,
    },
    o5: {
      unconfigured: '语音模型未配置：在「设置 › 模型与端点 › 前台语音模型」填写模型端点（o5-adapter.backendWsUrl）',
      ttsPromptMissing: (wsUrl) =>
        `端点 ${wsUrl}；generate_audio 开启但未配 TTS Prompt 音频（o5-adapter.ttsPromptAudioPath，v3 硬性必填，init 会被拒）——填模型部署服务器上的绝对路径，或关闭生成音频`,
      ok: (wsUrl, dialect) => `端点 ${wsUrl}（方言 ${dialect}）`,
      liveTokenMissing: (wsUrl) =>
        `端点 ${wsUrl}（GPT-Live）；未配 Token（o5-adapter.backendToken 或环境变量 O5_BACKEND_TOKEN 其一即可）——GPT-Live 用 Bearer 鉴权，没有 Token 开会话会被 401 拒绝`,
      liveOk: (wsUrl, model) => `端点 ${wsUrl}（GPT-Live，模型 ${model}），Token 已配置`,
      providerTokenMissing: (wsUrl, dialect, envNames) =>
        `端点 ${wsUrl}（${dialect}）；未配 API Key（o5-adapter.backendToken，或环境变量 O5_BACKEND_TOKEN / ${envNames} 其一即可），开会话会被拒绝`,
      providerOk: (wsUrl, dialect, model) => `端点 ${wsUrl}（${dialect}，模型 ${model}），API Key 已配置`,
      v4TtsPromptMissing: (wsUrl) =>
        `端点 ${wsUrl}（semantic-v4）；generate_audio 开启但未配 TTS Prompt 音频（o5-adapter.ttsPromptAudioPath），开会话会直接报错——` +
        `v4 上传本机 WAV：填本机 WAV 的绝对路径，或填 ${BUILTIN_REF_AUDIO_VALUE}（随包训练参考音频）；不要语音输出可关闭生成音频`,
      audioUnusable: (wsUrl, dialect, reason) => `端点 ${wsUrl}（方言 ${dialect}）；参考音频用不了，开会话会被拒：${reason}`,
      v3Builtin: (field, value) =>
        `semantic-v3 需要部署服务器上的路径：${field} 填的是 ${value}（随包音频只给 semantic-v4 用）——改成模型部署服务器上的绝对路径，或把「后端方言」切到 semantic-v4`,
      audioSummary: (value, seconds, converted) => `${value}（${seconds.toFixed(1)} 秒${converted ? '，上传前转成 16 kHz 单声道 PCM16' : ''}）`,
      v4Ok: (wsUrl, audio) => `端点 ${wsUrl}（方言 semantic-v4）${audio !== '' ? `；参考音频 ${audio}` : ''}`,
      voiceMissing: (wsUrl) =>
        `端点 ${wsUrl}（semantic-v4）；选用的音色已经不在音色库里了（可能被删了），开会话会被拒——去「设置 › 音色」重新选一个，或选「跟随模型设置」`,
      voiceSummary: (name, seconds) => `音色「${name}」（${seconds.toFixed(1)} 秒）`,
      standaloneUnsupported: (dialect) =>
        `o5-adapter.standaloneEnabled 已打开，但当前方言 ${dialect} 不支持 input.standalone（发了会被掐会话），不会发送：键入文字框不可用、` +
        '后台提问只弹卡或借管道回填、主动进度与后台无管道通知一律不发。只有 semantic-v4（工具调用开着）与 gpt-live 支持；要么切方言，要么关掉开关免得误判',
      standaloneAvailable: (dialect) =>
        `当前方言 ${dialect} 支持 input.standalone，但总开关 o5-adapter.standaloneEnabled 关着：键入文字、后台提问口播、主动进度、后台无管道通知都不会发。确认部署支持后可打开`,
      standaloneOk: (dialect) => `o5-adapter.standaloneEnabled 已打开，方言 ${dialect} 支持${dialect === 'semantic-v4' ? '（只在工具调用开着的会话发）' : ''}`,
    },
    brain: {
      noEndpoint: '未配置模型端点（brain.endpoint）',
      noKey: (endpoint) => `端点 ${endpoint}；未配 API Key（配置中心 brain.apiKey 或环境变量 BRAIN_API_KEY 其一即可）——后台任务会直接失败并提示「任务模型未配置」`,
      ok: (endpoint, model, keySource) => `端点 ${endpoint}（${model}），API Key 已配置（${keySource}）`,
    },
    keySource: { config: '配置中心', env: '环境变量' },
    executor: {
      noProfiles: '没有启用中的子智能体档位（「能力 › 子智能体」开启一个）',
      defaultMissing: (missing) => `默认档位的 CLI 没找到：${missing}`,
      partial: (found, missing) => `可用：${found}；缺失：${missing}`,
      ok: (found) => `可用：${found}`,
      modes: { interactive: '原生双向协议', acp: 'ACP', headless: '无头单轮' },
      notInstalled: '未安装',
      item: (name, label, mode) => `${name}（${label} · ${mode}）`,
      offSuffix: '（未启用）',
      detected: (list) => `；本机检测：${list}`,
      listSep: '、',
      adapterTag: (version, cached) => `适配器 ${version}${cached ? '' : '·未缓存'}`,
      adapterCold: (list) =>
        `；适配器还没缓存：${list}——首次运行要联网下载（约 130–150 MB），可在「能力 › 子智能体」点「预热适配器」提前下好`,
      notCachedSuffix: '（适配器未缓存）',
    },
    embedding: {
      noEndpoint: '未配置 embedding 端点：向量检索停用（降级 FTS-only），仅 FTS5 全文检索生效（不拦发车）',
      noKey: (field, value) => `端点已配置（search.${field} = ${value}）；未配 API Key（配置中心 search.embeddingApiKey 或环境变量 EMBEDDING_API_KEY 其一即可），向量检索降级 FTS-only`,
      ok: (field, value, keySource) => `已配置（search.${field} = ${value}，API Key 走${keySource}）`,
      localUnavailable: '本机 Embedding 网关未装载：向量检索暂为 FTS-only（不拦发车）',
      localUnknownModel: (model) => `本机模型 ${model} 不在清单里，请在设置里重新选择`,
      localNotDownloaded: (label, mb) => `本机模型未下载（${label}，约 ${mb}MB）：长期记忆只走关键词全文匹配，能用但召回较粗；去「设置 › 模型与端点 › 更多模型能力 › Embedding」点一下下载即可（不下载也不影响发车）`,
      localDownloading: (label, percent) => `本机模型下载中 ${percent}%（${label}）：下载完成后向量检索自动生效`,
      localDownloadFailed: (label, error) => `本机模型下载失败（${label}）：${error}；向量检索暂为 FTS-only，可在设置里重试`,
      localEngineFailed: (label, detail) => `本机 Embedding 引擎不可用（${label}）：${detail}；向量检索暂为 FTS-only`,
      localOk: (label, dim) => `本机模型已就绪（${label}，${dim} 维），记忆按语义召回，文本不出本机`,
    },
    asr: {
      notRegistered: 'asr namespace 未注册（asr 插件未装载）',
      off: '已关闭：用户语音段仅存音频，text_source=none；可一键重新开启本机语音转写（首次会下载模型，音频不出本机），会话记录才有文字可搜',
      noEndpoint: '外部服务已启用但未配转写端点（asr.endpoint）——转写静默降级 text_source=none',
      noKey: (endpoint) => `外部服务端点 ${endpoint}；未配 API Key（配置中心 asr.apiKey 或环境变量 ASR_API_KEY 其一即可）——鉴权失败时转写静默降级 text_source=none`,
      ok: (endpoint, model, keySource) => `外部服务：端点 ${endpoint}（${model}），API Key 已配置（${keySource}）`,
      remoteFailed: (when, kind, error, fallback) => `外部服务最近一次转写失败（${when}，${kind}）：${error}${fallback}`,
      remoteKinds: { config: '未配置', auth: '鉴权失败', timeout: '超时', unreachable: '连不上', protocol: '服务端报错', other: '其它错误' },
      remoteFallbackActive: (count) => `；已自动改用本机模型转写（本次启动 ${count} 段）`,
      remoteFallbackNoModel: '；本机模型没下载，无法自动改用本机——这些段只存了音频（text_source=none），可一键改用本机转写',
      remoteFallbackOff: '；「外部失败时改用本机」已关，这些段只存了音频（text_source=none）',
      localNoGateway: '本机转写未接入（asr 插件未经 core 启动），无法查看模型状态',
      localNotDownloaded: (model, sizeMb, auto) =>
        `本机转写已开启，模型 ${model}（约 ${sizeMb}MB）还没下载——${auto ? '会在后台自动下载，' : '点「下载模型」，'}下载完成前转写静默降级 text_source=none`,
      localDownloading: (model, percent, source, limitedMbps) =>
        `首次使用，正在后台下载本机模型 ${model}：${percent}%${source !== undefined ? `（${source}）` : ''}${limitedMbps !== undefined ? `，语音会话进行中已限速 ${limitedMbps}MB/s` : ''}——下载完成后自动生效`,
      localDownloadFailed: (model, error) => `本机模型 ${model} 下载失败（已下载的部分保留，重试从断点续传）：${error}`,
      localFailed: (detail) => `本机识别不可用：${detail}`,
      localReady: (model, residentMb, loaded) =>
        `本机转写：${model}，模型已就绪（音频不出本机；会话期间常驻内存约 ${residentMb}MB${loaded ? '，当前已加载' : '，空闲时不占内存'}）`,
    },
    speakerLock: {
      modes: { observe: '只观察', enforce: '拦截' },
      ok: (mode, label) => `模式「${mode}」已生效（${label} 模型已就绪）`,
      downloading: (mode, label, percent) => `模式为「${mode}」，${label} 模型下载中（${percent}%）——下完自动生效，在此之前不过滤`,
      downloadFailed: (mode, label, error) => `模式为「${mode}」，但 ${label} 模型下载失败：${error}——目前不过滤，去「设置 › 权限与安全 › 声纹锁」点重试`,
      notDownloaded: (mode, label, mb, auto) => `模式为「${mode}」，但 ${label} 模型未下载（约 ${mb}MB）——目前不过滤；${auto ? '去「设置 › 权限与安全 › 声纹锁」点下载' : '自动下载已关闭，去「设置 › 权限与安全 › 声纹锁」点下载'}`,
      customMissing: (mode, file) => `模式为「${mode}」，但自定义模型目录里没有模型文件：${file}——目前不过滤（自定义目录的文件需自己放，或把「模型目录」清空改用自动目录）`,
      sizeMismatch: (mode, fileBytes, sizeBytes) => `模式为「${mode}」，但模型文件体积不符（${fileBytes} ≠ ${sizeBytes} 字节，可能下载不完整）——目前不过滤，去「设置 › 权限与安全 › 声纹锁」重新下载`,
      engineFailed: (mode, detail) => `模式为「${mode}」，但声纹模型加载失败：${detail}——目前不过滤，去「设置 › 权限与安全 › 声纹锁」重新下载`,
    },
    perception: {
      noGateway: '感知网关未接入（perception 插件未装载或未经 core 启动）',
      running: '引擎运行中（模型齐备）',
      runningWakeOn: '引擎运行中（模型齐备）；桌宠「喊名字开始对话」已开启：桌宠显示着、没有进行中的对话时，喊唤醒词即开始对话',
      runningWakeOff: '引擎运行中（模型齐备），但桌宠「喊名字开始对话」没开（默认关）：现在喊唤醒词不会开始对话，在「设置 › 桌宠」打开',
      off: (detail) => `配置关闭${detail !== undefined ? `（${detail}）` : ''}`,
      modelsMissing: (list) => `模型缺失：${list}（运行 scripts/download-models.mjs；能力降级不拦发车）`,
      modelsMissingDesktop: {
        kws: (list) => `模型缺失：${list}（唤醒词模型随安装包提供，重启 CPM-o Desktop 会自动补齐，仍缺请重新安装；能力降级不拦发车）`,
        face: (list) => `模型缺失：${list}（人脸模型因许可限制不随安装包提供；能力降级不拦发车）`,
      },
      notRunning: '引擎未运行',
    },
    dataDir: {
      ok: (dir) => `${dir} 磁盘可写`,
      notWritable: (dir, error) => `${dir} 不可写：${error}`,
    },
    calculate: {
      off: '前台与后台的 calculate 都已关闭',
      backgroundOff: '后台任务模型已停用 calculate（brain-tools 开关）；前台照常可用',
      backgroundOffSuffix: '（后台任务模型已停用 calculate，只有前台在用）',
      missing: '工具表里没有 calculate（服务端是旧构建？）',
      unavailable: (detail) => `${detail}——用到计算时只会回「计算器运行环境不可用」（不拦发车）`,
      viewTools: '看工具管理',
    },
    prompts: {
      ok: '存着的提示词里没有写死的会话信息，也没有引用已下线的工具',
      stale: (items) => `${items}——建议恢复默认（只提醒，不会自动改你的提示词）`,
      fields: {
        'brain.systemPrompt': '任务模型系统提示词',
        'interaction.taskPrompt': '语音模型任务提示词',
        'interaction.delegationContract': '委派纪律',
        'interaction.taskPromptEn': '语音模型任务提示词（English）',
        'interaction.delegationContractEn': '委派纪律（English）',
      },
      runtimeContext: '写死了某次会话的运行时上下文（session_id / current_time_iso 等）',
      retiredTools: (tools) => `引用了已下线的工具 ${tools}`,
      legacyRules: {
        'delegate-all-facts': '沿用了旧版委派纪律「客观事实一律委派后台」（现在简单搜索、计算、轻量卡片优先用前台工具）',
        'cron-for-time': '沿用了旧版说法「取当前时间用 cron_schedule」（现在当前时间在会话运行时上下文里，不用建定时任务）',
        'legacy-default': '整段就是旧版的默认文本（新版默认已经改过）',
      },
      fromFile: (text) => `${text}（由配置文件提供，需在配置文件里改）`,
      itemSep: '；',
      reasonSep: '，',
      labelSep: '：',
      toolSep: '、',
    },
  },
  en: {
    labels: {
      sqlite: 'SQLite database',
      configSeed: 'Settings seed',
      o5: 'Voice model (MiniCPM-o 5.5)',
      o5Standalone: 'Standalone text channel',
      brain: 'Task model (background agent)',
      executor: 'Command execution · sub-agents',
      embedding: 'Embedding (memory recall)',
      asr: 'Speech-to-text (ASR)',
      speakerLock: 'Speaker lock',
      kws: 'Wake word (KWS)',
      face: 'Face detection trigger',
      dataDir: 'data/ directory',
      calculate: 'Calculator (calculate)',
      promptFresh: 'Stored prompts',
      promptStale: 'Prompts may be outdated',
      probeError: 'Check failed',
    },
    actions: {
      goSettings: 'Open settings',
      goEnable: 'Turn on',
      viewConfig: 'View settings',
      fillApiKey: 'Add API key',
      fillTtsPrompt: 'Add TTS prompt audio',
      fixAudio: 'Fix reference audio',
      fillToken: 'Add token',
      viewDataLocation: 'Show data location',
      viewTopology: 'Open topology',
      viewModelsDir: 'Open models directory',
      restoreDefault: 'Restore defaults',
      downloadModel: 'Download model',
      viewProgress: 'View progress',
      switchToLocal: 'Use on-device',
    },
    coreNotWired: 'Settings gateway not connected (available once admin-server is started via core)',
    sqlite: {
      writable: (file) => `${file} is writable`,
      notWritable: (file) => `${file} exists but is not writable; check file permissions`,
      notCreated: (file) => `Database file not created yet (core creates it on first start at ${file})`,
      dirNotWritable: (dir) => `Database directory is not writable: ${dir}`,
    },
    configSeed: {
      missing: (list) => `Namespaces not registered: ${list} (the corresponding plugins are not loaded)`,
      unseeded: (list) => `Defaults not written yet: ${list} (restart core to trigger seeding)`,
      ok: (expected, total) => `All ${expected} core namespaces registered and seeded (${total} in total)`,
    },
    o5: {
      unconfigured: 'Voice model not configured: enter the model endpoint under Settings › Models & endpoints › Voice models (o5-adapter.backendWsUrl)',
      ttsPromptMissing: (wsUrl) =>
        `Endpoint ${wsUrl}; generate_audio is on but no TTS prompt audio is set (o5-adapter.ttsPromptAudioPath, required by v3, init will be rejected). Enter the absolute path on the model server, or turn audio generation off`,
      ok: (wsUrl, dialect) => `Endpoint ${wsUrl} (dialect ${dialect})`,
      liveTokenMissing: (wsUrl) =>
        `Endpoint ${wsUrl} (GPT-Live); no token (set o5-adapter.backendToken or the O5_BACKEND_TOKEN environment variable). GPT-Live uses Bearer auth, so sessions will be rejected with 401 without a token`,
      liveOk: (wsUrl, model) => `Endpoint ${wsUrl} (GPT-Live, model ${model}), token configured`,
      providerTokenMissing: (wsUrl, dialect, envNames) =>
        `Endpoint ${wsUrl} (${dialect}); no API key (set o5-adapter.backendToken, or one of the environment variables O5_BACKEND_TOKEN / ${envNames}), so sessions will be rejected`,
      providerOk: (wsUrl, dialect, model) => `Endpoint ${wsUrl} (${dialect}, model ${model}), API key configured`,
      v4TtsPromptMissing: (wsUrl) =>
        `Endpoint ${wsUrl} (semantic-v4); generate_audio is on but no TTS prompt audio is set (o5-adapter.ttsPromptAudioPath), so sessions will fail to start. ` +
        `v4 uploads a local WAV: enter the absolute path of a WAV on this computer, or ${BUILTIN_REF_AUDIO_VALUE} (bundled training reference audio); or turn audio generation off`,
      audioUnusable: (wsUrl, dialect, reason) => `Endpoint ${wsUrl} (dialect ${dialect}); the reference audio can't be used, so sessions will be rejected: ${reason}`,
      v3Builtin: (field, value) =>
        `semantic-v3 needs a path on the model server: ${field} is ${value} (bundled audio only works with semantic-v4). Enter the absolute path on the model server, or switch the backend dialect to semantic-v4`,
      audioSummary: (value, seconds, converted) => `${value} (${seconds.toFixed(1)} s${converted ? ', converted to 16 kHz mono PCM16 before upload' : ''})`,
      v4Ok: (wsUrl, audio) => `Endpoint ${wsUrl} (dialect semantic-v4)${audio !== '' ? `; reference audio ${audio}` : ''}`,
      voiceMissing: (wsUrl) =>
        `Endpoint ${wsUrl} (semantic-v4); the selected voice is no longer in the voice library (it may have been deleted), so sessions will be rejected. ` +
        'Choose another voice in Settings › Voice, or choose "Follow model settings"',
      voiceSummary: (name, seconds) => `voice "${name}" (${seconds.toFixed(1)} s)`,
      standaloneUnsupported: (dialect) =>
        `o5-adapter.standaloneEnabled is on, but the current dialect ${dialect} does not support input.standalone (sending would get the session closed), so nothing is sent: ` +
        'the typed-text box is unavailable, background questions only show a card or borrow a pipe, and proactive progress / orphan notices are never sent. ' +
        'Only semantic-v4 (with tool calls on) and gpt-live support it; switch the dialect or turn the switch off to avoid confusion',
      standaloneAvailable: (dialect) =>
        `The current dialect ${dialect} supports input.standalone, but the master switch o5-adapter.standaloneEnabled is off: typed text, spoken background questions, proactive progress and orphan notices are not sent. Turn it on once the deployment is confirmed to support it`,
      standaloneOk: (dialect) => `o5-adapter.standaloneEnabled is on and dialect ${dialect} supports it${dialect === 'semantic-v4' ? ' (sent only in sessions with tool calls on)' : ''}`,
    },
    brain: {
      noEndpoint: 'Model endpoint not configured (brain.endpoint)',
      noKey: (endpoint) => `Endpoint ${endpoint}; no API key (set brain.apiKey in settings or the BRAIN_API_KEY environment variable). Background tasks will fail with "task model not configured"`,
      ok: (endpoint, model, keySource) => `Endpoint ${endpoint} (${model}), API key configured (${keySource})`,
    },
    keySource: { config: 'settings', env: 'environment variable' },
    executor: {
      noProfiles: 'No sub-agent profile is enabled (turn one on under Capabilities › Sub-agents)',
      defaultMissing: (missing) => `CLI of the default profile not found: ${missing}`,
      partial: (found, missing) => `Available: ${found}; missing: ${missing}`,
      ok: (found) => `Available: ${found}`,
      modes: { interactive: 'native two-way protocol', acp: 'ACP', headless: 'headless one-shot' },
      notInstalled: 'not installed',
      item: (name, label, mode) => `${name} (${label} · ${mode})`,
      offSuffix: ' (off)',
      detected: (list) => `; detected on this machine: ${list}`,
      listSep: ', ',
      adapterTag: (version, cached) => `adapter ${version}${cached ? '' : ', not cached'}`,
      adapterCold: (list) =>
        `; adapters not cached yet: ${list}. The first run downloads them (about 130-150 MB); use "Warm up adapter" under Capabilities › Sub-agents to fetch them in advance`,
      notCachedSuffix: ' (adapter not cached)',
    },
    embedding: {
      noEndpoint: 'No embedding endpoint: vector search is off (FTS-only fallback), only FTS5 full-text search works (does not block starting)',
      noKey: (field, value) => `Endpoint configured (search.${field} = ${value}); no API key (set search.embeddingApiKey in settings or the EMBEDDING_API_KEY environment variable), vector search falls back to FTS-only`,
      ok: (field, value, keySource) => `Configured (search.${field} = ${value}, API key from ${keySource})`,
      localUnavailable: 'On-device embedding gateway not loaded: vector search is FTS-only for now (does not block starting)',
      localUnknownModel: (model) => `On-device model ${model} is not in the catalogue; pick one again in settings`,
      localNotDownloaded: (label, mb) => `On-device model not downloaded (${label}, about ${mb} MB): long-term memory is matched by keywords only — usable, but recall is coarser. Download it under Settings › Models & endpoints › More model capabilities › Embedding with one click (not downloading does not block starting)`,
      localDownloading: (label, percent) => `On-device model downloading ${percent}% (${label}): vector search turns on automatically once it finishes`,
      localDownloadFailed: (label, error) => `On-device model download failed (${label}): ${error}; vector search is FTS-only for now, retry in settings`,
      localEngineFailed: (label, detail) => `On-device embedding engine unavailable (${label}): ${detail}; vector search is FTS-only for now`,
      localOk: (label, dim) => `On-device model ready (${label}, ${dim}-dim): memory is recalled by meaning and text never leaves this machine`,
    },
    asr: {
      notRegistered: 'asr namespace not registered (asr plugin not loaded)',
      off: 'Turned off: user speech is stored as audio only, text_source=none; turn on-device speech-to-text back on in one click (downloads a model the first time, audio never leaves this computer) so session history becomes searchable',
      noEndpoint: 'External service enabled but no transcription endpoint (asr.endpoint); transcription silently falls back to text_source=none',
      noKey: (endpoint) => `External service endpoint ${endpoint}; no API key (set asr.apiKey in settings or the ASR_API_KEY environment variable). On auth failure transcription silently falls back to text_source=none`,
      ok: (endpoint, model, keySource) => `External service: endpoint ${endpoint} (${model}), API key configured (${keySource})`,
      remoteFailed: (when, kind, error, fallback) => `The external service's last transcription failed (${when}, ${kind}): ${error}${fallback}`,
      remoteKinds: { config: 'not configured', auth: 'authentication failed', timeout: 'timed out', unreachable: 'unreachable', protocol: 'server error', other: 'other error' },
      remoteFallbackActive: (count) => `; switched to the on-device model automatically (${count} segment${count === 1 ? '' : 's'} since start)`,
      remoteFallbackNoModel: '; the on-device model is not downloaded, so it could not take over: these segments were stored as audio only (text_source=none). Switch to on-device speech-to-text in one click',
      remoteFallbackOff: '; "Use on-device when the external service fails" is off, so these segments were stored as audio only (text_source=none)',
      localNoGateway: 'On-device speech-to-text is not connected (asr plugin not started via core); model status unavailable',
      localNotDownloaded: (model, sizeMb, auto) =>
        `On-device speech-to-text is on, but the model ${model} (about ${sizeMb} MB) is not downloaded yet: ${auto ? 'it downloads automatically in the background' : 'click "Download model"'}; until then transcription silently falls back to text_source=none`,
      localDownloading: (model, percent, source, limitedMbps) =>
        `First use: downloading the on-device model ${model} in the background: ${percent}%${source !== undefined ? ` (${source})` : ''}${limitedMbps !== undefined ? `, limited to ${limitedMbps} MB/s while a voice session is running` : ''}; it takes effect automatically when done`,
      localDownloadFailed: (model, error) => `Downloading the on-device model ${model} failed (the downloaded part is kept; retrying resumes from there): ${error}`,
      localFailed: (detail) => `On-device recognition unavailable: ${detail}`,
      localReady: (model, residentMb, loaded) =>
        `On-device speech-to-text: ${model}, model ready (audio stays on this computer; uses about ${residentMb} MB of memory during sessions${loaded ? ', loaded now' : ', none while idle'})`,
    },
    speakerLock: {
      modes: { observe: 'Observe', enforce: 'Enforce' },
      ok: (mode, label) => `Mode "${mode}" is in effect (${label} model ready)`,
      downloading: (mode, label, percent) => `Mode is "${mode}"; the ${label} model is downloading (${percent}%) — it takes effect when done, nothing is filtered until then`,
      downloadFailed: (mode, label, error) => `Mode is "${mode}", but the ${label} model download failed: ${error} — nothing is filtered for now; retry under Settings › Permissions & security › Speaker lock`,
      notDownloaded: (mode, label, mb, auto) => `Mode is "${mode}", but the ${label} model is not downloaded (about ${mb} MB) — nothing is filtered for now; ${auto ? 'download it under Settings › Permissions & security › Speaker lock' : 'automatic download is off, download it under Settings › Permissions & security › Speaker lock'}`,
      customMissing: (mode, file) => `Mode is "${mode}", but the custom models directory has no model file: ${file} — nothing is filtered for now (put the file there yourself, or clear "Models directory" to use the automatic one)`,
      sizeMismatch: (mode, fileBytes, sizeBytes) => `Mode is "${mode}", but the model file has the wrong size (${fileBytes} ≠ ${sizeBytes} bytes, probably incomplete) — nothing is filtered for now; download it again under Settings › Permissions & security › Speaker lock`,
      engineFailed: (mode, detail) => `Mode is "${mode}", but the speaker model failed to load: ${detail} — nothing is filtered for now; download it again under Settings › Permissions & security › Speaker lock`,
    },
    perception: {
      noGateway: 'Perception gateway not connected (perception plugin not loaded or admin-server not started via core)',
      running: 'Engine running (models present)',
      runningWakeOn: 'Engine running (models present); the pet\'s "Call its name to talk" is on: while the pet is showing and no conversation is running, saying a wake word starts a conversation',
      runningWakeOff: 'Engine running (models present), but the pet\'s "Call its name to talk" is off (the default): saying a wake word does nothing for now; turn it on in Settings › Desktop pet',
      off: (detail) => `Turned off in settings${detail !== undefined ? ` (${detail})` : ''}`,
      modelsMissing: (list) => `Models missing: ${list} (run scripts/download-models.mjs; degraded, does not block starting)`,
      modelsMissingDesktop: {
        kws: (list) => `Models missing: ${list} (the wake word model ships with the installer; restarting CPM-o Desktop restores it, reinstall if it is still missing; degraded, does not block starting)`,
        face: (list) => `Models missing: ${list} (face models are not shipped with the installer for licensing reasons; degraded, does not block starting)`,
      },
      notRunning: 'Engine not running',
    },
    dataDir: {
      ok: (dir) => `${dir} is writable`,
      notWritable: (dir, error) => `${dir} is not writable: ${error}`,
    },
    calculate: {
      off: 'calculate is turned off for both the voice model and the task model',
      backgroundOff: 'calculate is turned off for the task model (brain-tools switch); the voice model still uses it',
      backgroundOffSuffix: ' (turned off for the task model; only the voice model uses it)',
      missing: 'calculate is not in the tool table (old server build?)',
      unavailable: (detail) => `${detail}. Calculations will only answer "calculator runtime unavailable" (does not block starting)`,
      viewTools: 'View tools',
    },
    prompts: {
      ok: 'Stored prompts contain no baked-in session details and reference no retired tools',
      stale: (items) => `${items}. Restoring the defaults is recommended (nothing is changed automatically)`,
      fields: {
        'brain.systemPrompt': 'Task model system prompt',
        'interaction.taskPrompt': 'Voice model task prompt',
        'interaction.delegationContract': 'Delegation rules',
        'interaction.taskPromptEn': 'Voice model task prompt (English)',
        'interaction.delegationContractEn': 'Delegation rules (English)',
      },
      runtimeContext: 'contains the runtime context of one past session (session_id / current_time_iso …)',
      retiredTools: (tools) => `references retired tools ${tools}`,
      legacyRules: {
        'delegate-all-facts': 'keeps the old delegation rule "delegate every objective fact" (simple search, math and light cards now use foreground tools first)',
        'cron-for-time': 'keeps the old advice "use cron_schedule to get the current time" (the time now comes with the session runtime context)',
        'legacy-default': 'is an old default text word for word (the default has changed since)',
      },
      fromFile: (text) => `${text} (provided by the config file; edit it there)`,
      itemSep: '; ',
      reasonSep: ', ',
      labelSep: ': ',
      toolSep: ', ',
    },
  },
};

export interface HealthRouteOptions {
  /** 配置中心网关（缺席 = 未经 core 启动，依赖它的检查项全部 fail）。 */
  config?: ConfigGateway;
  /** SQLite 库文件路径（缺省按 workspace 根 data/harness.db 推导）。 */
  dbFile?: string;
  /** data/ 目录（缺省 = dbFile 所在目录）。 */
  dataDir?: string;
  /** 感知网关（缺席 = perception 插件未装载，两引擎项报 warn）。 */
  perception?: PerceptionGateway;
  /** 语音转写网关（本机方式看模型 / 识别线程状态；缺席时本机方式报 warn）。 */
  asr?: AsrGateway;
  /** 本机 Embedding 网关（provider=local 时看模型是否已下载 / 引擎状态；缺席时报 warn）。 */
  searchEmbedding?: SearchEmbeddingGateway;
  /** 声纹锁网关（开着时看模型是否就绪、是否真在生效；缺席 / mode=off 时不出这一项）。 */
  speakerLock?: SpeakerLockGateway;
  /** 音色库网关（semantic-v4 选了库里的音色时查它还在不在、文件读不读得出来；缺席时只查随包音色）。 */
  voices?: VoiceLibraryGateway;
  /** 环境变量来源（测试可注入；缺省 process.env）。 */
  env?: NodeJS.ProcessEnv;
  /** 子智能体网关（各 CLI 检测；缺席时 executor 项按配置粗查 PATH）。 */
  agents?: AgentRunnerGateway;
  /** 当前工具表（前台 + 后台 + MCP / 动态工具的名字；prompt-freshness 判「已下线的工具」用；缺席按空表）。 */
  toolNames?: () => readonly string[];
  /** 任务模型工具表元数据（calculate 项读其可用性；缺席时不出这一项）。 */
  brainTools?: () => readonly BrainToolInfo[];
  /** 读工具表前先刷新要起进程自检的工具（calculate 的 Python 自检）；/health/precheck 最多等 AGENT_PROBE_WAIT_MS。 */
  refreshBrainTools?: () => Promise<void>;
  /** calculate 自己报的运行环境可用性（不看 brain-tools 开关：后台关了、前台仍在用时也能看出问题）；缺席时退回工具表里的值。 */
  calculateRuntime?: () => BrainToolAvailability | undefined;
}

/**
 * 配置中心 seed 完整性的期望 namespace（core 全插件面）。
 * 'executor' 的配置面经 ctx.inject 延迟注册（config-center 以 ctx.set 发布服务后即正常激活）。
 */
const EXPECTED_CONFIG_NAMESPACES: readonly string[] = [
  'o5-adapter',
  'brain',
  'agent-runner',
  'executor',
  'search',
  'memory',
  'metrics',
  'rule-gate',
  'tools',
  'wire-ledger',
  'developer',
];

/** workspace 根推导（与 core constants 同策略：向上找 pnpm-workspace.yaml）。 */
function resolveWorkspaceRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

/**
 * PATH 内查可执行文件（含路径分隔符的按路径直查）；找不到回 undefined。
 * Windows 没有执行位（X_OK 等同存在），可执行靠扩展名：没带扩展名时按 PATHEXT（缺省 .COM;.EXE;.BAT;.CMD）逐个试——
 * npm 装的 CLI 在 Windows 上是 claude.cmd 一类，裸名查不到。
 */
export function whichSync(bin: string, env: NodeJS.ProcessEnv, platform: string = process.platform): string | undefined {
  const windows = platform === 'win32';
  const probe = (file: string): boolean => {
    try {
      if (!windows) fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const extensions = windows && path.extname(bin) === '' ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext !== '') : [''];
  const resolve = (base: string): string | undefined => extensions.map((ext) => `${base}${ext}`).find(probe);
  if (bin.includes('/') || (windows && bin.includes('\\'))) return resolve(bin);
  for (const dir of (env.PATH ?? '').split(windows ? ';' : ':')) {
    if (dir === '') continue;
    const found = resolve(path.join(dir, bin));
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 从 namespace 描述里取字段当前值（namespace/字段缺失回 undefined）。 */
function fieldValue(descriptor: ConfigNamespaceDescriptor | undefined, key: string): unknown {
  return descriptor?.fields.find((field) => field.key === key)?.value;
}

function stringField(descriptor: ConfigNamespaceDescriptor | undefined, key: string): string {
  const value = fieldValue(descriptor, key);
  return typeof value === 'string' ? value : '';
}

/** secret 字段是否已在配置中心设置（describe 输出为脱敏形态 {set, masked}）。 */
function secretFieldSet(descriptor: ConfigNamespaceDescriptor | undefined, key: string): boolean {
  const value = fieldValue(descriptor, key);
  return typeof value === 'object' && value !== null && (value as { set?: unknown }).set === true;
}

// ─────────────────────────────────────────────────────────────
// 各检查项（均为只读探测；返回单个 item）
// ─────────────────────────────────────────────────────────────

function checkSqlite(dbFile: string, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'sqlite', label: t.labels.sqlite, action: { label: t.actions.viewDataLocation, href: LINK_ABOUT } };
  if (fs.existsSync(dbFile)) {
    try {
      fs.accessSync(dbFile, fs.constants.W_OK);
      return { ...base, status: 'ok', detail: t.sqlite.writable(dbFile) };
    } catch {
      return { ...base, status: 'fail', detail: t.sqlite.notWritable(dbFile) };
    }
  }
  try {
    fs.accessSync(path.dirname(dbFile), fs.constants.W_OK);
    return { ...base, status: 'warn', detail: t.sqlite.notCreated(dbFile) };
  } catch {
    return { ...base, status: 'fail', detail: t.sqlite.dirNotWritable(path.dirname(dbFile)) };
  }
}

function checkConfigSeed(config: ConfigGateway | undefined, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'config-seed', label: t.labels.configSeed, action: { label: t.actions.viewTopology, href: LINK_TOPOLOGY } };
  if (!config) return { ...base, status: 'fail', detail: t.coreNotWired };
  const descriptors = config.describeAll();
  const present = new Map(descriptors.map((descriptor) => [descriptor.namespace, descriptor]));
  const missing = EXPECTED_CONFIG_NAMESPACES.filter((namespace) => !present.has(namespace));
  if (missing.length > 0) {
    return { ...base, status: 'fail', detail: t.configSeed.missing(missing.join(', ')) };
  }
  // seedDefaults 落库后 namespace 版本 >= 1；0 表示默认值尚未写入配置表
  const unseeded = EXPECTED_CONFIG_NAMESPACES.filter((namespace) => (present.get(namespace)?.version ?? 0) < 1);
  if (unseeded.length > 0) {
    return { ...base, status: 'warn', detail: t.configSeed.unseeded(unseeded.join(', ')) };
  }
  return { ...base, status: 'ok', detail: t.configSeed.ok(EXPECTED_CONFIG_NAMESPACES.length, descriptors.length) };
}

/** 第三方前台模型 provider（与 core o5-adapter 的 THIRD_PARTY_REALTIME_DIALECTS / PROVIDER_TOKEN_ENV 同口径；admin-server 不依赖 core，这里是字面副本）。 */
const THIRD_PARTY_FRONTEND_PROVIDERS: Readonly<Record<string, { env: readonly string[]; defaultModel: string }>> = {
  'gemini-live': { env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], defaultModel: 'models/gemini-4-live' },
  'qwen-omni-realtime': { env: ['DASHSCOPE_API_KEY'], defaultModel: 'qwen3.8-omni-flash-realtime' },
};

function checkO5(config: ConfigGateway | undefined, env: NodeJS.ProcessEnv, t: PrecheckText, voices?: VoiceLibraryGateway): HealthPrecheckItem {
  const base = { key: 'o5-adapter', label: t.labels.o5, action: { label: t.actions.goSettings, href: settingsLink('o5-adapter', 'backendWsUrl') } };
  if (!config) return { ...base, status: 'fail', detail: t.coreNotWired };
  const descriptor = config.describe('o5-adapter');
  const wsUrl = stringField(descriptor, 'backendWsUrl').trim();
  if (wsUrl === '') {
    return { ...base, status: 'fail', detail: t.o5.unconfigured };
  }
  const dialect = stringField(descriptor, 'dialect');
  if (dialect === 'gpt-live') {
    // GPT-Live 不读 MiniCPM-o 5.5 专属项（TTS Prompt / 训练壳 / checkpoint / 配方），不报那类告警；端点 + Token 是必需项（Bearer 鉴权）
    const tokenSet = secretFieldSet(descriptor, 'backendToken') || (env.O5_BACKEND_TOKEN ?? '').trim() !== '';
    if (!tokenSet) {
      return {
        ...base,
        status: 'fail',
        detail: t.o5.liveTokenMissing(wsUrl),
        action: { label: t.actions.fillToken, href: settingsLink('o5-adapter', 'backendToken') },
      };
    }
    const model = stringField(descriptor, 'liveModel').trim() || 'gpt-live-1';
    return { ...base, status: 'ok', detail: t.o5.liveOk(wsUrl, model), action: { label: t.actions.viewConfig, href: settingsLink('o5-adapter') } };
  }
  const provider = THIRD_PARTY_FRONTEND_PROVIDERS[dialect];
  if (provider !== undefined) {
    // 第三方前台模型（Gemini Live / Qwen-Omni Realtime）不读 MiniCPM-o 5.5 专属项（TTS Prompt / 训练壳 / 配方），
    // 不报那类告警；端点 + API Key 是必需项
    const tokenSet = secretFieldSet(descriptor, 'backendToken') ||
      ['O5_BACKEND_TOKEN', ...provider.env].some((name) => (env[name] ?? '').trim() !== '');
    if (!tokenSet) {
      return {
        ...base,
        status: 'fail',
        detail: t.o5.providerTokenMissing(wsUrl, dialect, provider.env.join(' / ')),
        action: { label: t.actions.fillToken, href: settingsLink('o5-adapter', 'backendToken') },
      };
    }
    const model = stringField(descriptor, 'providerModel').trim() || provider.defaultModel;
    return { ...base, status: 'ok', detail: t.o5.providerOk(wsUrl, dialect, model), action: { label: t.actions.viewConfig, href: settingsLink('o5-adapter') } };
  }
  // 与 core 的 resolveAudioPlan 一致：v5 通过 ref_audio_lang 选用模型音色，不读取本机音色或参考音频。
  if (dialect === 'semantic-v5') {
    return { ...base, status: 'ok', detail: t.o5.ok(wsUrl, dialect), action: { label: t.actions.viewConfig, href: settingsLink('o5-adapter') } };
  }
  const generateAudio = fieldValue(descriptor, 'generateAudio') === true;
  const ttsPromptAudioPath = stringField(descriptor, 'ttsPromptAudioPath');
  // 参考音频两个键（生成音频关着时 TTS Prompt 不发、不查）
  const audioFields: Array<[string, string]> = [
    ['systemRefAudioPath', stringField(descriptor, 'systemRefAudioPath')],
    ['ttsPromptAudioPath', generateAudio ? ttsPromptAudioPath : ''],
  ];
  const fixAudio = (key: string) => ({ label: t.actions.fixAudio, href: settingsLink('o5-adapter', key) });
  if (dialect === 'semantic-v4') return checkO5V4Audio(base, wsUrl, generateAudio, audioFields, t, stringField(descriptor, 'voice').trim(), voices);
  // semantic-v3：两个键是部署服务器路径；填了 builtin:（随包音频只给 v4 用）开会话即被拒
  if (dialect === '' || dialect === 'semantic-v3') {
    const builtin = audioFields.find(([, value]) => value.trim().startsWith(BUILTIN_AUDIO_PREFIX));
    if (builtin !== undefined) {
      return {
        ...base,
        status: 'fail',
        detail: t.o5.audioUnusable(wsUrl, 'semantic-v3', t.o5.v3Builtin(`o5-adapter.${builtin[0]}`, builtin[1].trim())),
        action: fixAudio(builtin[0]),
      };
    }
  }
  // v3 硬性约束：generate_audio=true 必须带 tts_prompt_audio，否则 init 会被后端拒绝
  if (generateAudio && ttsPromptAudioPath === '') {
    return {
      ...base,
      status: 'warn',
      detail: t.o5.ttsPromptMissing(wsUrl),
      action: { label: t.actions.fillTtsPrompt, href: settingsLink('o5-adapter', 'ttsPromptAudioPath') },
    };
  }
  return { ...base, status: 'ok', detail: t.o5.ok(wsUrl, dialect === '' ? 'semantic-v3' : dialect), action: { label: t.actions.viewConfig, href: settingsLink('o5-adapter') } };
}

type WireDialectModule = typeof import('@cpmo/core/dist/plugins/o5-adapter/wire-dialect');

/**
 * 支持 input.standalone 的方言：直接从 core 的 DIALECTS_WITH_STANDALONE 取，不在体检里维护硬编码副本
 * （semantic-v4 另要求会话工具调用开着）。懒加载同 initAudioModule：本文件在 desktop.ts chdir 之前就随
 * index.ts 载入，顶层不能 import @cpmo/core；取不到（core 未构建 / 旧构建）时返回空表。
 */
let standaloneDialectsCache: readonly string[] | undefined;
function standaloneDialects(): readonly string[] {
  if (standaloneDialectsCache !== undefined) return standaloneDialectsCache;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@cpmo/core/dist/plugins/o5-adapter/wire-dialect') as WireDialectModule;
    standaloneDialectsCache = mod.DIALECTS_WITH_STANDALONE;
    return standaloneDialectsCache;
  } catch {
    return [];
  }
}

/**
 * standalone 总开关 × 方言能力对账：开着但方言不支持 → warn（开关形同虚设，别误以为后台能插话）；
 * 关着但方言支持 → ok + off（提示可开）；开着且支持 → ok；关着且不支持（v3 用户的常态）→ 不出现这一项。
 */
function checkO5Standalone(config: ConfigGateway | undefined, t: PrecheckText): HealthPrecheckItem | undefined {
  if (!config) return undefined;
  const descriptor = config.describe('o5-adapter');
  if (stringField(descriptor, 'backendWsUrl').trim() === '') return undefined;
  const enabled = fieldValue(descriptor, 'standaloneEnabled') === true;
  const dialect = stringField(descriptor, 'dialect') || 'semantic-v3';
  const supported = standaloneDialects().includes(dialect);
  const base = { key: 'o5-standalone', label: t.labels.o5Standalone };
  const field = { label: t.actions.goSettings, href: settingsLink('o5-adapter', 'standaloneEnabled') };
  if (enabled && !supported) return { ...base, status: 'warn', detail: t.o5.standaloneUnsupported(dialect), action: field };
  if (!enabled && supported) return { ...base, status: 'ok', off: true, detail: t.o5.standaloneAvailable(dialect), action: { label: t.actions.goEnable, href: field.href } };
  if (enabled && supported) return { ...base, status: 'ok', detail: t.o5.standaloneOk(dialect), action: { label: t.actions.viewConfig, href: field.href } };
  return undefined;
}

/** 随包音频前缀与首个随包文件（与 core o5-adapter/init-audio 的 BUILTIN_AUDIO_PREFIX / BUILTIN_REF_AUDIO 同值）。 */
const BUILTIN_AUDIO_PREFIX = 'builtin:';
const BUILTIN_REF_AUDIO_VALUE = `${BUILTIN_AUDIO_PREFIX}ref_minicpm_signature_fix.wav`;
/** 体检里拼进原因的配置键人话名（与 core o5-adapter 开会话报错同口径）。 */
const AUDIO_FIELD_LABELS: Record<string, string> = {
  systemRefAudioPath: 'System 参考音频（o5-adapter.systemRefAudioPath）',
  ttsPromptAudioPath: 'TTS Prompt 音频（o5-adapter.ttsPromptAudioPath）',
};

type InitAudioModule = typeof import('@cpmo/core/dist/plugins/o5-adapter/init-audio');

/**
 * core 的 init 音频加载器（与开会话同一份：builtin 解析 / WAV 校验 / 缓存）。懒加载且只取这一个小模块：本文件在
 * desktop.ts chdir 之前就随 index.ts 载入，模块顶层不能 import @cpmo/core（core 常量按 cwd 求值）；体检运行时 core 早已载入。
 * 取不到（运行中的 core 是加 v4 之前的旧构建）返回 undefined：不校验文件，只查必填。
 */
function initAudioModule(): InitAudioModule | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('@cpmo/core/dist/plugins/o5-adapter/init-audio') as InitAudioModule;
  } catch {
    return undefined;
  }
}

/**
 * semantic-v4 体检：两个音频键 = 本机文件（builtin: / 绝对路径 / ~/），开会话时读出以 base64 WAV 上传——读不出来会话开不起来，fail。
 * 选了音色（o5-adapter.voice 非空，与 core o5-adapter 同口径）：生成音频时 TTS Prompt 换成它（不再要求 ttsPromptAudioPath），
 * System 参考音频本来填了的也换成它；库里的音色经音色库网关取文件（不在了 = fail，指到音色区块）。
 */
function checkO5V4Audio(
  base: Pick<HealthPrecheckItem, 'key' | 'label' | 'action'>,
  wsUrl: string,
  generateAudio: boolean,
  audioFields: Array<[string, string]>,
  t: PrecheckText,
  voiceId = '',
  voices?: VoiceLibraryGateway,
): HealthPrecheckItem {
  const voiceAction = { label: t.actions.fixAudio, href: settingsLink('o5-adapter', 'voice') };
  let voice: { value: string; name: string } | undefined;
  if (voiceId !== '') {
    const info = voices?.list().find((item) => item.id === voiceId);
    if (voiceId.startsWith(BUILTIN_AUDIO_PREFIX)) {
      voice = { value: voiceId, name: info?.name ?? voiceId };
    } else if (voices !== undefined) {
      const file = voices.audioFile(voiceId);
      if (info === undefined || file === undefined) return { ...base, status: 'fail', detail: t.o5.voiceMissing(wsUrl), action: voiceAction };
      voice = { value: file, name: info.name };
    }
  }
  if (voice === undefined && voiceId === '' && generateAudio && audioFields[1]![1].trim() === '') {
    return { ...base, status: 'fail', detail: t.o5.v4TtsPromptMissing(wsUrl), action: { label: t.actions.fillTtsPrompt, href: settingsLink('o5-adapter', 'ttsPromptAudioPath') } };
  }
  const loader = initAudioModule();
  const summaries: string[] = [];
  const seen = new Set<string>();
  // 选了音色：两处里本来有值的（TTS Prompt 只在生成音频时）都换成音色那份；音色网关缺席（库里的音色取不到文件）时不校验文件
  const fields: Array<[string, string, string | undefined]> = audioFields.map(([key, value]) => {
    const used = key === 'ttsPromptAudioPath' ? generateAudio : value.trim() !== '';
    if (voiceId === '' || !used) return [key, value, undefined];
    return [key, voice?.value ?? '', voice?.name];
  });
  for (const [key, value, voiceName] of fields) {
    const trimmed = value.trim();
    if (trimmed === '' || loader === undefined) continue;
    try {
      const audio = loader.loadInitAudio(trimmed, { label: AUDIO_FIELD_LABELS[key] ?? key });
      if (!seen.has(trimmed)) summaries.push(voiceName !== undefined ? t.o5.voiceSummary(voiceName, audio.durationSec) : t.o5.audioSummary(trimmed, audio.durationSec, audio.converted));
      seen.add(trimmed);
    } catch (error) {
      return {
        ...base,
        status: 'fail',
        detail: t.o5.audioUnusable(wsUrl, 'semantic-v4', error instanceof Error ? error.message : String(error)),
        action: voiceName !== undefined ? voiceAction : { label: t.actions.fixAudio, href: settingsLink('o5-adapter', key) },
      };
    }
  }
  return { ...base, status: 'ok', detail: t.o5.v4Ok(wsUrl, summaries.join(t.prompts.itemSep)), action: { label: t.actions.viewConfig, href: settingsLink('o5-adapter') } };
}

function checkBrain(config: ConfigGateway | undefined, env: NodeJS.ProcessEnv, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'brain', label: t.labels.brain, action: { label: t.actions.goSettings, href: settingsLink('brain', 'endpoint') } };
  if (!config) return { ...base, status: 'fail', detail: t.coreNotWired };
  const descriptor = config.describe('brain');
  const endpoint = stringField(descriptor, 'endpoint');
  if (endpoint === '') return { ...base, status: 'fail', detail: t.brain.noEndpoint };
  // config-or-env：配置中心 brain.apiKey 与环境变量 BRAIN_API_KEY 二者其一即 ok
  const keyInConfig = secretFieldSet(descriptor, 'apiKey');
  const keyInEnv = (env.BRAIN_API_KEY ?? '').trim() !== '';
  if (!keyInConfig && !keyInEnv) {
    return { ...base, status: 'fail', detail: t.brain.noKey(endpoint), action: { label: t.actions.fillApiKey, href: settingsLink('brain', 'apiKey') } };
  }
  const model = stringField(descriptor, 'model');
  return {
    ...base,
    status: 'ok',
    detail: t.brain.ok(endpoint, model, keyInConfig ? t.keySource.config : t.keySource.env),
    action: { label: t.actions.viewConfig, href: settingsLink('brain') },
  };
}

interface AgentProfileShape {
  binPath?: string;
  enabled?: boolean;
}

/** 版本串里取出版本号（「2.1.281 (Claude Code)」→ 2.1.281；取不到用原串前 24 字）。 */
function shortVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  return /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/.exec(version)?.[0] ?? version.slice(0, 24);
}

/** 有子智能体网关：逐个列出六个 CLI 的检测结果与各档位实际运行模式；走 ACP 适配器的档位另看适配器是否已缓存。 */
function checkAgents(agents: AgentRunnerGateway, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'executor', label: t.labels.executor, action: { label: t.actions.goSettings, href: settingsLink('agent-runner') } };
  const list = agents.list();
  const describe = (item: AgentCliStatus): string => {
    // 适配器档位：版本号是钉死的适配器版本，不是 CLI 版本——单独标成「适配器 x.y.z」并注明是否已缓存
    if (item.adapter !== undefined) return t.executor.item(item.name, item.label, `${t.executor.modes[item.mode]} · ${t.executor.adapterTag(item.adapter.version, item.adapter.cached)}`);
    return t.executor.item(item.name, `${item.label}${item.found && item.version !== undefined ? ` ${shortVersion(item.version)}` : ''}`, t.executor.modes[item.mode]);
  };
  const join = (items: AgentCliStatus[]): string => items.map(describe).join(t.executor.listSep);
  const enabled = list.filter((item) => item.enabled);
  const found = enabled.filter((item) => item.found);
  const missing = enabled.filter((item) => !item.found);
  const cold = found.filter((item) => item.adapter !== undefined && !item.adapter.cached);
  const detected = list
    .map((item) => {
      const version = item.adapter?.version ?? shortVersion(item.version) ?? '';
      const state = item.found ? `✓${version}` : `✗${t.executor.notInstalled}`;
      const coldSuffix = item.found && item.adapter !== undefined && !item.adapter.cached ? t.executor.notCachedSuffix : '';
      return `${item.name} ${state}${coldSuffix}${item.enabled ? '' : t.executor.offSuffix}`;
    })
    .join(' · ');
  const tail = t.executor.detected(detected);
  const coldNote = cold.length > 0 ? t.executor.adapterCold(cold.map((item) => item.name).join(t.executor.listSep)) : '';
  const withAgents = { ...base, agents: list };
  if (enabled.length === 0) return { ...withAgents, status: 'warn', detail: `${t.executor.noProfiles}${tail}` };
  if (missing.some((item) => item.isDefault)) return { ...withAgents, status: 'fail', detail: `${t.executor.defaultMissing(join(missing))}${coldNote}${tail}` };
  if (missing.length > 0) return { ...withAgents, status: 'warn', detail: `${t.executor.partial(join(found), join(missing))}${coldNote}${tail}` };
  if (cold.length > 0) return { ...withAgents, status: 'warn', detail: `${t.executor.ok(join(found))}${coldNote}${tail}` };
  return { ...withAgents, status: 'ok', detail: `${t.executor.ok(join(found))}${tail}` };
}

function checkExecutor(config: ConfigGateway | undefined, env: NodeJS.ProcessEnv, t: PrecheckText, agents?: AgentRunnerGateway): HealthPrecheckItem {
  if (agents !== undefined) return checkAgents(agents, t);
  const base = { key: 'executor', label: t.labels.executor, action: { label: t.actions.goSettings, href: settingsLink('agent-runner', 'profiles') } };
  if (!config) return { ...base, status: 'fail', detail: t.coreNotWired };
  const descriptor = config.describe('agent-runner');
  const profiles = (fieldValue(descriptor, 'profiles') ?? {}) as Record<string, AgentProfileShape>;
  const defaultProfile = stringField(descriptor, 'defaultProfile');
  const found: string[] = [];
  const missing: string[] = [];
  let defaultMissing = false;
  for (const [name, profile] of Object.entries(profiles)) {
    if (profile.enabled !== true) continue;
    const bin = profile.binPath ?? name;
    if (whichSync(bin, env) !== undefined) {
      found.push(`${name}(${bin})`);
    } else {
      missing.push(`${name}(${bin})`);
      if (name === defaultProfile) defaultMissing = true;
    }
  }
  if (found.length === 0 && missing.length === 0) {
    return { ...base, status: 'warn', detail: t.executor.noProfiles };
  }
  if (defaultMissing) {
    return { ...base, status: 'fail', detail: t.executor.defaultMissing(missing.join('、')) };
  }
  if (missing.length > 0) {
    return { ...base, status: 'warn', detail: t.executor.partial(found.join('、'), missing.join('、')) };
  }
  return { ...base, status: 'ok', detail: t.executor.ok(found.join('、')) };
}

/**
 * Embedding（记忆语义召回）：默认本机方式——模型**不自动下载**，用户没点下载就是 FTS-only（warn，不拦发车，入口「去下载模型」落到本机模型字段）；
 * 下载中 / 下载失败 / 引擎失败 → warn；模型齐备且引擎没失败 → ok。外部方式沿用端点 / Key 检查（config-or-env）。
 */
function checkEmbedding(
  config: ConfigGateway | undefined,
  env: NodeJS.ProcessEnv,
  t: PrecheckText,
  embedding: SearchEmbeddingGateway | undefined,
): HealthPrecheckItem {
  const remoteBase = { key: 'embedding', label: t.labels.embedding, action: { label: t.actions.goSettings, href: settingsLink('search', 'embeddingEndpoint') } };
  if (!config) return { ...remoteBase, status: 'fail', detail: t.coreNotWired };
  const descriptor = config.describe('search');
  const provider = descriptor?.fields.find((item) => item.key === 'embeddingProvider')?.value;
  if (provider !== 'remote') return checkEmbeddingLocal(embedding, t);

  const endpoint = descriptor?.fields.find((item) => item.key === 'embeddingEndpoint');
  if (endpoint === undefined || typeof endpoint.value !== 'string' || endpoint.value === '') {
    return { ...remoteBase, status: 'warn', detail: t.embedding.noEndpoint };
  }
  // config-or-env：配置中心 search.embeddingApiKey 与环境变量 EMBEDDING_API_KEY 二者其一即 ok
  const keyInConfig = secretFieldSet(descriptor, 'embeddingApiKey');
  const keyInEnv = (env.EMBEDDING_API_KEY ?? '').trim() !== '';
  if (!keyInConfig && !keyInEnv) {
    return {
      ...remoteBase,
      status: 'warn',
      detail: t.embedding.noKey(endpoint.key, String(endpoint.value)),
      action: { label: t.actions.fillApiKey, href: settingsLink('search', 'embeddingApiKey') },
    };
  }
  return {
    ...remoteBase,
    status: 'ok',
    detail: t.embedding.ok(endpoint.key, String(endpoint.value), keyInConfig ? t.keySource.config : t.keySource.env),
    action: { label: t.actions.viewConfig, href: settingsLink('search') },
  };
}

function checkEmbeddingLocal(embedding: SearchEmbeddingGateway | undefined, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'embedding', label: t.labels.embedding, action: { label: t.actions.goSettings, href: settingsLink('search', 'localModel') } };
  if (embedding === undefined) return { ...base, status: 'warn', detail: t.embedding.localUnavailable };
  const status = embedding.status();
  const model = status.models.find((item) => item.id === status.localModel);
  if (model === undefined) return { ...base, status: 'warn', detail: t.embedding.localUnknownModel(String(status.localModel)) };
  const phase = model.download.phase;
  if (phase === 'downloading' || phase === 'verifying') {
    const percent = model.download.totalBytes > 0 ? Math.min(100, Math.floor((model.download.receivedBytes / model.download.totalBytes) * 100)) : 0;
    return { ...base, status: 'warn', detail: t.embedding.localDownloading(model.label, percent) };
  }
  if (!model.installed) {
    const detail = phase === 'error' ? t.embedding.localDownloadFailed(model.label, model.download.error ?? '') : t.embedding.localNotDownloaded(model.label, Math.round(model.sizeBytes / (1024 * 1024)));
    return { ...base, status: 'warn', detail, action: { label: t.actions.downloadModel, href: settingsLink('search', 'localModel') } };
  }
  if (status.engine.state === 'failed') {
    return { ...base, status: 'warn', detail: t.embedding.localEngineFailed(model.label, status.engine.detail ?? '') };
  }
  return { ...base, status: 'ok', detail: t.embedding.localOk(model.label, model.dim), action: { label: t.actions.viewConfig, href: settingsLink('search') } };
}

/**
 * ASR 语音转写：默认开启；用户关掉时 ok 说明 + off 标记（界面另给「一键重新开启本机语音转写」）。开着时按转写方式分：
 * - local（本机自启）：模型没下载 / 后台下载中 / 下载失败 / 识别线程失败 → warn（转写降级 text_source=none，不拦发车）；
 * - remote（外部服务）：端点 / Key 缺失 → warn（dashscope-ws 的端点可留空，按 workspace / 区域推导）；配置齐了但最近一次转写失败
 *   （比最近一次成功更晚）→ warn，带失败时间 / 大类 / 原因与回退本机的情况，处置入口「改用本机」。
 */
function checkAsr(config: ConfigGateway | undefined, env: NodeJS.ProcessEnv, t: PrecheckText, asr: AsrGateway | undefined): HealthPrecheckItem {
  const base = { key: 'asr', label: t.labels.asr, action: { label: t.actions.goSettings, href: settingsLink('asr', 'provider') } };
  if (!config) return { ...base, status: 'fail', detail: t.coreNotWired };
  const descriptor = config.describe('asr');
  if (descriptor === undefined) {
    return { ...base, status: 'warn', detail: t.asr.notRegistered, action: { label: t.actions.viewTopology, href: LINK_TOPOLOGY } };
  }
  if (fieldValue(descriptor, 'enabled') !== true) {
    return { ...base, status: 'ok', off: true, detail: t.asr.off, action: { label: t.actions.goEnable, href: settingsLink('asr', 'enabled') } };
  }
  if (stringField(descriptor, 'provider') !== 'remote') return checkAsrLocal(asr, t, base);
  const endpoint = stringField(descriptor, 'endpoint');
  if (endpoint === '' && stringField(descriptor, 'remoteProvider') !== 'dashscope-ws') {
    return { ...base, status: 'warn', detail: t.asr.noEndpoint, action: { label: t.actions.goSettings, href: settingsLink('asr', 'endpoint') } };
  }
  // config-or-env：配置中心 asr.apiKey 与环境变量 ASR_API_KEY 二者其一即 ok
  const keyInConfig = secretFieldSet(descriptor, 'apiKey');
  const keyInEnv = (env.ASR_API_KEY ?? '').trim() !== '';
  if (!keyInConfig && !keyInEnv) {
    return { ...base, status: 'warn', detail: t.asr.noKey(endpoint), action: { label: t.actions.fillApiKey, href: settingsLink('asr', 'apiKey') } };
  }
  const failing = remoteFailureItem(asr, t, base);
  if (failing !== undefined) return failing;
  const model = stringField(descriptor, 'model');
  return {
    ...base,
    status: 'ok',
    detail: t.asr.ok(endpoint, model, keyInConfig ? t.keySource.config : t.keySource.env),
    action: { label: t.actions.viewConfig, href: settingsLink('asr') },
  };
}

const MB = 1024 * 1024;

/** 体检里的时刻：本机时区，今天只写时分秒，否则带月日（不依赖运行环境的 Intl 数据）。 */
export function formatPrecheckTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const today = new Date(now);
  const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate();
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

/** 外部服务最近一次转写失败且晚于最近一次成功 → warn（带回退本机的情况）；否则 undefined。 */
function remoteFailureItem(asr: AsrGateway | undefined, t: PrecheckText, base: Pick<HealthPrecheckItem, 'key' | 'label' | 'action'>): HealthPrecheckItem | undefined {
  let status: AsrStatus | undefined;
  try {
    status = asr?.status();
  } catch {
    return undefined;
  }
  const remote = status?.remote;
  const failure = remote?.lastFailure;
  if (remote === undefined || failure === undefined) return undefined;
  if (remote.lastSuccessAt !== undefined && remote.lastSuccessAt > failure.at) return undefined;
  const fallback = !remote.fallbackEnabled ? t.asr.remoteFallbackOff : remote.fallbackReady ? (remote.fallbacks > 0 ? t.asr.remoteFallbackActive(remote.fallbacks) : '') : t.asr.remoteFallbackNoModel;
  return {
    ...base,
    status: 'warn',
    detail: t.asr.remoteFailed(formatPrecheckTime(failure.at), t.asr.remoteKinds[failure.kind] ?? failure.kind, failure.error, fallback),
    action: { label: t.actions.switchToLocal, href: settingsLink('asr', 'provider') },
  };
}

/** 本机自启：模型是否就绪（体积齐、下载状态）、识别线程是否失败。 */
function checkAsrLocal(asr: AsrGateway | undefined, t: PrecheckText, base: Pick<HealthPrecheckItem, 'key' | 'label' | 'action'>): HealthPrecheckItem {
  if (asr === undefined) return { ...base, status: 'warn', detail: t.asr.localNoGateway };
  const status = asr.status();
  const model = status.models.find((item) => item.id === status.effectiveModelId);
  if (model === undefined) return { ...base, status: 'warn', detail: t.asr.localNoGateway };
  const href = settingsLink('asr', 'localModel');
  const download = model.download;
  if (download.phase === 'downloading' || download.phase === 'verifying') {
    const percent = download.totalBytes > 0 ? Math.floor((download.receivedBytes / download.totalBytes) * 100) : 0;
    const limited = download.limitBytesPerSecond !== undefined ? Math.round((download.limitBytesPerSecond / MB) * 10) / 10 : undefined;
    return { ...base, status: 'warn', detail: t.asr.localDownloading(model.label, percent, download.source, limited), action: { label: t.actions.viewProgress, href } };
  }
  if (!model.installed) {
    const detail =
      download.phase === 'error' && download.error !== undefined
        ? t.asr.localDownloadFailed(model.label, download.error)
        : t.asr.localNotDownloaded(model.label, Math.round(model.sizeBytes / MB), status.autoDownload === true);
    return { ...base, status: 'warn', detail, action: { label: t.actions.downloadModel, href } };
  }
  if (status.engine.state === 'failed') {
    return { ...base, status: 'warn', detail: t.asr.localFailed(status.engine.detail ?? ''), action: { label: t.actions.goSettings, href } };
  }
  const loaded = status.engine.state === 'ready' || status.engine.state === 'loading';
  return { ...base, status: 'ok', detail: t.asr.localReady(model.label, model.residentMb, loaded), action: { label: t.actions.viewConfig, href: settingsLink('asr') } };
}

/**
 * 声纹锁：默认 mode=off，关着（或插件停用、网关缺席）时**不出这一项**——不是每个人都要它，不该在清单里占一行。
 * 开着（只观察 / 拦截）时看是否真在生效：模型下载中 / 下载失败 / 未下载 / 体积不符 / 引擎加载失败都是静默降级为不拦截 → warn
 * （不拦发车），入口落到声纹锁配置面（模型卡在那里）；生效 → ok。
 */
function checkSpeakerLock(gateway: SpeakerLockGateway | undefined, t: PrecheckText): HealthPrecheckItem | undefined {
  if (gateway === undefined) return undefined;
  const status = gateway.status();
  if (!status.enabled || status.mode === 'off') return undefined;
  const href = settingsLink('speakerLock', 'mode');
  const base = { key: 'speaker-lock', label: t.labels.speakerLock, action: { label: t.actions.goSettings, href } };
  const mode = t.speakerLock.modes[status.mode];
  const model = status.model;
  if (status.effective) return { ...base, status: 'ok', detail: t.speakerLock.ok(mode, model.label), action: { label: t.actions.viewConfig, href } };
  const download = { label: t.actions.downloadModel, href };
  switch (model.state) {
    case 'downloading': {
      const percent = model.download.totalBytes > 0 ? Math.min(100, Math.floor((model.download.receivedBytes / model.download.totalBytes) * 100)) : 0;
      return { ...base, status: 'warn', detail: t.speakerLock.downloading(mode, model.label, percent), action: { label: t.actions.viewProgress, href } };
    }
    case 'failed':
      return { ...base, status: 'warn', detail: t.speakerLock.downloadFailed(mode, model.label, model.download.error ?? ''), action: download };
    case 'missing':
      return model.customDir
        ? { ...base, status: 'warn', detail: t.speakerLock.customMissing(mode, model.path) }
        : { ...base, status: 'warn', detail: t.speakerLock.notDownloaded(mode, model.label, Math.round(model.sizeBytes / (1024 * 1024)), status.autoDownload), action: download };
    case 'sizeMismatch':
      return { ...base, status: 'warn', detail: t.speakerLock.sizeMismatch(mode, model.fileBytes ?? 0, model.sizeBytes), ...(model.customDir ? {} : { action: download }) };
    default:
      return { ...base, status: 'warn', detail: t.speakerLock.engineFailed(mode, status.engine.detail ?? status.unavailable ?? '') };
  }
}

/**
 * 桌宠「喊名字开始对话」开关（pet.wakeToTalk，默认关）：唤醒词在会话外起作用全靠它（docs/desktop-pet.md §11）。
 * 没接配置中心 / 没有 pet 配置面（老服务端、非 core 启动）回 undefined——体检项照旧只报引擎状态。
 */
function petWakeToTalk(config: ConfigGateway | undefined): boolean | undefined {
  const value = fieldValue(config?.describe('pet'), 'wakeToTalk');
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * 感知引擎单项（kws/face）：运行中 ok；配置关闭（off 标记）/模型缺失/初始化失败 warn（感知可降级，不拦发车）。
 * KWS 运行中时按桌宠「喊名字开始对话」开关如实说明：开着 = 待机喊唤醒词即开始对话；关着（默认）= 说明要去哪打开，处置入口深链到该开关。
 */
function checkPerceptionEngine(
  key: 'perception-kws' | 'perception-face',
  engine: PerceptionEngineStatus | undefined,
  t: PrecheckText,
  wakeToTalk?: boolean,
  desktop = false,
): HealthPrecheckItem {
  const enabledField = key === 'perception-kws' ? 'kwsEnabled' : 'faceEnabled';
  const label = key === 'perception-kws' ? t.labels.kws : t.labels.face;
  const base = { key, label, action: { label: t.actions.goSettings, href: settingsLink('perception', enabledField) } };
  if (engine === undefined) {
    return { ...base, status: 'warn', detail: t.perception.noGateway, action: { label: t.actions.viewTopology, href: LINK_TOPOLOGY } };
  }
  if (engine.running) {
    if (key === 'perception-kws' && wakeToTalk === false) {
      return { ...base, status: 'ok', detail: t.perception.runningWakeOff, action: { label: t.actions.goEnable, href: settingsLink('pet', 'wakeToTalk') } };
    }
    const detail = key === 'perception-kws' && wakeToTalk === true ? t.perception.runningWakeOn : t.perception.running;
    return { ...base, status: 'ok', detail, action: { label: t.actions.viewConfig, href: settingsLink('perception') } };
  }
  if (!engine.enabled) {
    return { ...base, status: 'warn', off: true, detail: t.perception.off(engine.detail), action: { label: t.actions.goEnable, href: settingsLink('perception', enabledField) } };
  }
  if (!engine.modelsPresent) {
    return {
      ...base,
      status: 'warn',
      detail: desktop
        ? t.perception.modelsMissingDesktop[key === 'perception-kws' ? 'kws' : 'face'](engine.missingModels.join('、'))
        : t.perception.modelsMissing(engine.missingModels.join('、')),
      action: { label: t.actions.viewModelsDir, href: settingsLink('perception', 'modelsDir') },
    };
  }
  return { ...base, status: 'warn', detail: engine.detail ?? t.perception.notRunning };
}

/**
 * 计算器：读任务模型工具表里 calculate 的可用性（core calculate-tool.ts：静态检查 + `worker --probe` 自检）。
 * 前台（o5-adapter.calculateEnabled）与后台（brain-tools.calculateEnabled）都关 → ok + off；可用 → ok，说明里带解释器版本与
 * relativedelta 用的哪套实现；不可用 → warn（计算会如实失败，不拦发车）。处置入口：工具管理页（能力页）。
 */
function checkCalculate(
  config: ConfigGateway | undefined,
  brainTools: (() => readonly BrainToolInfo[]) | undefined,
  t: PrecheckText,
  runtime?: () => BrainToolAvailability | undefined,
): HealthPrecheckItem | undefined {
  if (brainTools === undefined) return undefined;
  const base = { key: 'calculate', label: t.labels.calculate };
  const action = { label: t.calculate.viewTools, href: LINK_CAPABILITIES };
  const frontOn = config === undefined || fieldValue(config.describe('o5-adapter'), 'calculateEnabled') !== false;
  const tool = brainTools().find((item) => item.name === 'calculate');
  const backOn = tool !== undefined && tool.enabled !== false && tool.availability.status !== 'disabled';
  if (!frontOn && !backOn) return { ...base, status: 'ok', off: true, detail: t.calculate.off, action };
  if (tool === undefined) return { ...base, status: 'warn', detail: t.calculate.missing, action };
  // 运行环境看工具自己报的（不看后台开关）；旧网关没有这个口子时退回工具表里的值（后台关了就只能报「已停用」）
  const availability = runtime?.() ?? tool.availability;
  if (availability.status === 'disabled') return { ...base, status: 'ok', detail: t.calculate.backgroundOff, action };
  const suffix = backOn ? '' : t.calculate.backgroundOffSuffix;
  if (availability.status === 'ok') return { ...base, status: 'ok', detail: `${availability.detail}${suffix}`, action };
  return { ...base, status: 'warn', detail: `${t.calculate.unavailable(availability.detail)}${suffix}`, action };
}

function checkDataDir(dataDir: string, t: PrecheckText): HealthPrecheckItem {
  const base = { key: 'data-dir', label: t.labels.dataDir, action: { label: t.actions.viewDataLocation, href: LINK_ABOUT } };
  const probeFile = path.join(dataDir, `.precheck-${process.pid}`);
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(probeFile, 'precheck');
    fs.rmSync(probeFile, { force: true });
    return { ...base, status: 'ok', detail: t.dataDir.ok(dataDir) };
  } catch (error) {
    return { ...base, status: 'fail', detail: t.dataDir.notWritable(dataDir, String(error)) };
  }
}

function checkPromptFreshness(config: ConfigGateway | undefined, toolNames: (() => readonly string[]) | undefined, t: PrecheckText): HealthPrecheckItem {
  const first = PROMPT_FRESHNESS_FIELDS[0]!;
  const base = { key: 'prompt-freshness', label: t.labels.promptFresh, action: { label: t.actions.viewConfig, href: settingsLink(first.namespace, first.key) } };
  if (!config) return { ...base, status: 'warn', detail: t.coreNotWired };
  let tools: ReadonlySet<string>;
  try {
    tools = new Set(toolNames?.() ?? []);
  } catch {
    tools = new Set(); // 工具表读不出：按空表（已下线的工具照样报）
  }
  const findings: StalePromptFinding[] = [];
  for (const { namespace, key } of PROMPT_FRESHNESS_FIELDS) {
    const field = config.describe(namespace)?.fields.find((item) => item.key === key);
    if (field === undefined || typeof field.value !== 'string' || field.value === field.defaultValue) continue;
    const reasons = stalePromptReasons(field.value, tools, `${namespace}.${key}`);
    if (reasons.length === 0) continue;
    findings.push({
      namespace,
      key,
      label: t.prompts.fields[`${namespace}.${key}`] ?? `${namespace}.${key}`,
      reasons,
      ...(field.source === 'file' ? { fromFile: true } : {}),
    });
  }
  if (findings.length === 0) return { ...base, status: 'ok', detail: t.prompts.ok };
  const describe = (finding: StalePromptFinding): string => {
    const reasons = finding.reasons
      .map((reason) =>
        reason.kind === 'runtime-context'
          ? t.prompts.runtimeContext
          : reason.kind === 'retired-tool'
            ? t.prompts.retiredTools(reason.tools.join(t.prompts.toolSep))
            : reason.rules.map((rule) => t.prompts.legacyRules[rule]).join(t.prompts.reasonSep),
      )
      .join(t.prompts.reasonSep);
    const line = `${finding.label}${t.prompts.labelSep}${reasons}`;
    return finding.fromFile === true ? t.prompts.fromFile(line) : line;
  };
  const target = findings[0]!;
  return {
    ...base,
    label: t.labels.promptStale,
    status: 'warn',
    detail: t.prompts.stale(findings.map(describe).join(t.prompts.itemSep)),
    action: { label: t.actions.restoreDefault, href: settingsLink(target.namespace, target.key) },
    prompts: findings,
  };
}

// ─────────────────────────────────────────────────────────────
// 路由注册
// ─────────────────────────────────────────────────────────────

/** 运行全部检查项（单项异常折叠为该项 fail，不向上抛）；lang 决定 label / detail / action.label 的语言。 */
export function runPrecheck(options: HealthRouteOptions = {}, lang: PrecheckLang = 'zh'): HealthPrecheckItem[] {
  const t = TEXT[lang];
  const env = options.env ?? process.env;
  const dbFile = options.dbFile ?? path.resolve(resolveWorkspaceRoot(), 'data/harness.db');
  const dataDir = options.dataDir ?? path.dirname(dbFile);
  // 返回 undefined 的检查项本次不出现（声纹锁关着时）
  const probes: Array<() => HealthPrecheckItem | undefined> = [
    () => checkSqlite(dbFile, t),
    () => checkConfigSeed(options.config, t),
    () => checkO5(options.config, env, t, options.voices),
    () => checkO5Standalone(options.config, t),
    () => checkBrain(options.config, env, t),
    () => checkExecutor(options.config, env, t, options.agents),
    () => checkEmbedding(options.config, env, t, options.searchEmbedding),
    () => checkAsr(options.config, env, t, options.asr),
    () => checkSpeakerLock(options.speakerLock, t),
    () => checkPerceptionEngine('perception-kws', options.perception?.status().kws, t, petWakeToTalk(options.config), isDesktopEnv(env)),
    () => checkPerceptionEngine('perception-face', options.perception?.status().face, t, undefined, isDesktopEnv(env)),
    () => checkCalculate(options.config, options.brainTools, t, options.calculateRuntime),
    () => checkDataDir(dataDir, t),
    () => checkPromptFreshness(options.config, options.toolNames, t),
  ];
  return probes.flatMap((probe, index): HealthPrecheckItem[] => {
    try {
      const item = probe();
      return item !== undefined ? [item] : [];
    } catch (error) {
      return [{ key: `probe-${index}`, label: t.labels.probeError, status: 'fail', detail: String(error) }];
    }
  });
}

/** 体检前等子智能体 CLI 版本探测的上限：超过就先用缓存出结果（探测仍在后台跑完、下次命中缓存）。 */
const AGENT_PROBE_WAIT_MS = 2_500;

export function registerHealthRoutes(router: Router, options: HealthRouteOptions = {}): void {
  router.get('/health/precheck', async (req, res) => {
    // 子智能体 CLI 版本探测与 calculate 的 Python 自检并行等，最多 AGENT_PROBE_WAIT_MS（超时先用缓存出结果，探测在后台跑完）
    const refreshes: Array<Promise<unknown>> = [];
    if (options.agents !== undefined) refreshes.push(options.agents.refresh().catch(() => undefined));
    if (options.refreshBrainTools !== undefined) refreshes.push(options.refreshBrainTools().catch(() => undefined));
    if (refreshes.length > 0) {
      await Promise.race([
        Promise.all(refreshes),
        new Promise((resolve) => setTimeout(resolve, AGENT_PROBE_WAIT_MS).unref()),
      ]);
    }
    res.json(ok({ items: runPrecheck(options, pickPrecheckLang(req.get('accept-language'))) }));
  });
}
