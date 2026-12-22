/**
 * 全局常量集中定义（工程要求：常量统一放置，禁止魔法数字散落）。
 */

/** O5 输入采样率（Hz，16kHz mono）。 */
export const INPUT_SAMPLE_RATE = 16_000;

/** O5 输出（TTS）采样率（Hz，24kHz）。 */
export const OUTPUT_SAMPLE_RATE = 24_000;

/** 每个 unit 的时长（秒）。音频时钟红线：每秒必须喂一个 unit。 */
export const UNIT_SECONDS = 1;

/** PCM16 每 sample 字节数。 */
export const PCM16_BYTES_PER_SAMPLE = 2;

/** float32 每 sample 字节数。 */
export const FLOAT32_BYTES_PER_SAMPLE = 4;

/** 一个 unit 的 PCM16 字节数（16000 samples * 2 bytes）。 */
export const UNIT_PCM16_BYTES = INPUT_SAMPLE_RATE * UNIT_SECONDS * PCM16_BYTES_PER_SAMPLE;

/** one-in-flight 流控：待发队列上限（超出丢最旧）。 */
export const MAX_QUEUED_UNITS = 2;

/**
 * one-in-flight 流控：首个 ACK 到来前（后端冷启动/预热窗口）的待发队列上限。
 * 真机首 ACK 实测可达 17s+，此窗口内按 MAX_QUEUED_UNITS 丢帧会把用户开场白
 * 整段丢掉；改为缓冲不丢。首 ACK 后回到 MAX_QUEUED_UNITS 保实时性，存量积压
 * 随 ACK 逐个排空（v3 后端 ACK ~300ms/unit，约 3 倍速追上实时）。
 */
export const COLD_START_MAX_QUEUED_UNITS = 30;

/**
 * 网关排队中（已收到 session.queued / queue_update、还没 queue_done）最多缓存几个音频 unit（ACK 队列与 outbox 同口径）。
 * 排队门控随进度续期，排队可能持续几分钟；整段缓存会让分到 worker 后模型先嚼几十秒前的旧音频，
 * 每 unit 处理约 1 秒，积压很久都追不回实时。只留最近几秒：快轮到时开口的那句不丢，更早的「喂？在吗」丢掉。
 * 准备阶段（queue_done → session.created）与会话切换的冷启动不受此限（仍按 COLD_START_MAX_QUEUED_UNITS / outbox 上限缓存）。
 */
export const QUEUE_HOLD_MAX_UNITS = 3;

/** tool_result 单次回填字节上限（超出必须走 delta/done 流式切片）。 */
export const TOOL_RESULT_MAX_BYTES = 2_048;

/** O5 semantic v3 协议版本号。 */
export const O5_PROTOCOL_VERSION = '3';

/** O5 semantic v4 协议版本号（init 音频改为 base64 WAV；方言 semantic-v4）。 */
export const O5_PROTOCOL_VERSION_V4 = '4';
export const O5_PROTOCOL_VERSION_V5 = '5';

/** input_id 生成格式：unit_%03d（与 Go 版 adapter 对齐，unit_index 回退重建依赖它）。 */
export const INPUT_ID_PREFIX = 'unit_';
export const INPUT_ID_PAD = 3;

export function formatInputId(seq: number): string {
  return `${INPUT_ID_PREFIX}${String(seq).padStart(INPUT_ID_PAD, '0')}`;
}

/** AgentBus 默认最大跳数（防回环，借鉴 MOSS）。 */
export const BUS_DEFAULT_MAX_HOP = 4;

/**
 * 大脑 ReAct 默认轮数上限与超时（2026-10 放宽：后台任务按「做完为止」给预算——
 * 旧默认 8 轮 / 单轮 60s / 整任务 10 分钟让 glm 级模型生成一张大画布第 2 轮就被判「后台响应超时」）。
 * 老库里从没改过的旧默认种子由 brain 插件启动时迁移到新值（见 core plugins/brain/config-migrations.ts）。
 */
export const BRAIN_MAX_ROUNDS = 100;
/** 单轮模型调用超时默认值（ms）：10 分钟。 */
export const BRAIN_TIMEOUT_MS = 600_000;
/** brain 整任务墙钟超时默认值（ms）：2 小时（与单轮 timeoutMs 互补：单轮管一次模型调用，总超时管整个委派）。 */
export const BRAIN_TOTAL_TIMEOUT_MS = 7_200_000;

/**
 * 结构化进度上报：note 字段（最近一步结果摘要）截断字符上界。
 * 上报时机是事件驱动（每次工具调用 / 授权等待 / 收尾 / 终态）而非固定轮次——
 * 每轮硬报一条会与 tool_result 重复并撑爆 128 条环形缓冲，稀释"做到哪了"的信息密度。
 */
export const BRAIN_PROGRESS_NOTE_CHARS = 200;

/** ApiResponse 业务码。 */
export const API_CODE = {
  OK: 0,
  ERROR: 1,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  /** 语义冲突（任务正在收尾等：请求合法但当前状态下无法生效）。 */
  CONFLICT: 409,
  INTERNAL: 500,
} as const;

export type ApiCode = (typeof API_CODE)[keyof typeof API_CODE];
