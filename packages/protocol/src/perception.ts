/**
 * 感知事件与感知网关（architecture.md §4 G2 感知规则，选型 2026-08-31）。
 *
 * PerceptionEvent：唤醒词/人脸命中的统一事件形态，由 perception 插件产出，
 * 送 rule-gate 走 G1→G2→G3。与 BusMessage 区分：这是"感知信号"，
 * 不是机器人消息（命中规则后才产生 Bus 广播）。
 *
 * PerceptionGateway：admin-server 面向感知面的网关接口（与 ConfigGateway/
 * MetricsGateway 同一模式：admin-server 只依赖本接口，不依赖 core 实现）。
 */
import { z } from 'zod';

export const perceptionEventKindSchema = z.enum(['wake', 'face']);
export type PerceptionEventKind = z.infer<typeof perceptionEventKindSchema>;

export const perceptionEventSchema = z.object({
  kind: perceptionEventKindSchema,
  /** kind='wake'：命中的唤醒词（原文，如「小助手」）。 */
  keyword: z.string().optional(),
  /** kind='face'：命中的 gallery person_id。 */
  personId: z.string().optional(),
  /** kind='face'：命中人的显示名（冗余带上，规则 action 话术可用）。 */
  personName: z.string().optional(),
  /** 置信度：KWS 无逐词分数时置 1；人脸为 cosine 相似度。 */
  confidence: z.number(),
  /** epoch ms。 */
  ts: z.number().int().nonnegative(),
});
export type PerceptionEvent = z.infer<typeof perceptionEventSchema>;

// ─────────────────────────────────────────────────────────────
// 感知状态（管理界面「感知状态卡」数据源）
// ─────────────────────────────────────────────────────────────

/** 单引擎状态：配置开关 + 模型在位 + 实际运行三者分开报（缺模型≠配置关闭）。 */
export interface PerceptionEngineStatus {
  /** 配置中心开关。 */
  enabled: boolean;
  /** 模型文件是否齐备。 */
  modelsPresent: boolean;
  /** 缺失的模型文件清单（modelsPresent=false 时非空）。 */
  missingModels: string[];
  /** 引擎当前是否在跑（enabled && modelsPresent && 初始化成功）。 */
  running: boolean;
  /** 附加说明（初始化失败原因等）。 */
  detail?: string;
}

/**
 * 会话外感知通道（/ws/perception，桌宠「喊名字开始对话」）此刻的状态：引擎「已就绪」不等于有人在听——
 * 只有桌宠武装上了（开关开、桌宠显示着、没有语音会话、麦克风开得了）才有一路声音在喂唤醒词引擎。
 */
export interface PerceptionWakeFeedStatus {
  /** 此刻有一路在喂（服务端已回 perception.ready{armed:true} 且连接还在）。 */
  armed: boolean;
}

export interface PerceptionStatus {
  kws: PerceptionEngineStatus;
  face: PerceptionEngineStatus;
  /** 人脸 gallery 已注册人数。 */
  galleryCount: number;
  /**
   * 会话外感知通道状态（admin-server 的 GET /perception/status 合进来；core 的 status() 不带，老服务端也没有）。
   * 缺席 = 不知道有没有在听（界面只讲条件，不下结论）。
   */
  wakeFeed?: PerceptionWakeFeedStatus;
}

// ─────────────────────────────────────────────────────────────
// 人脸 gallery
// ─────────────────────────────────────────────────────────────

export interface FacePersonSummary {
  personId: string;
  name: string;
  /** 注册时用的照片张数（1-3，取均值嵌入）。 */
  sampleCount: number;
  createdAt: number;
}

/** 人脸注册请求：1-3 张 JPEG 的 base64（无 data: 前缀）。 */
export interface FaceRegisterRequest {
  name: string;
  images: string[];
}

/** admin-server 感知网关（gateway 模式；实现见 @cpmo/core plugins/perception）。 */
export interface PerceptionGateway {
  status(): PerceptionStatus;
  listPersons(): FacePersonSummary[];
  /** 注册：1-3 张照片求均值嵌入。无法检出人脸/参数不合法时抛 Error（路由折叠为 400）。 */
  registerPerson(request: FaceRegisterRequest): Promise<FacePersonSummary>;
  /** 删除：不存在返回 false。 */
  deletePerson(personId: string): boolean;
  /**
   * 喂一块 16kHz 单声道 PCM16（s16le 原字节）给 KWS（会话外的感知独立通道 /ws/perception 用；KWS 未运行时静默丢弃）。
   * 可选：老实现 / 测试替身缺席时 /ws/perception 回 armed=false（reason=unavailable）。
   */
  feedAudio?(pcm16: Uint8Array): void;
  /** 订阅感知命中（唤醒词 / 人脸，与送 rule-gate 的是同一份事件）；返回退订函数。可选，缺席同 feedAudio。 */
  subscribe?(listener: (event: PerceptionEvent) => void): () => void;
}

// ─────────────────────────────────────────────────────────────
// 感知独立音频通道 /ws/perception（桌宠「喊名字开始对话」，docs/desktop-pet.md §11）
// ─────────────────────────────────────────────────────────────

/**
 * 会话外的感知音频通道挂载路径（admin-server 上与 /ws、/ws/interaction 并列）：
 * 上行 = 二进制帧，每帧一块 16kHz 单声道 PCM16（s16le 原字节，浏览器侧关掉回声消除 / 降噪 / 自动增益的裸采集——architecture.md §4
 * G2「感知通道用独立裸采集流」）；下行 = 本节的 JSON 帧。只喂 KWS，不建 O5 连接、不经 Fork、不落 wire 台账、不录音。
 * 同一时刻只收一路（先连上的占用，后来的回 armed=false / feed_taken）；有语音会话在连 / 在跑时上行丢弃、唤醒不下发（单通道红线）。
 */
export const PERCEPTION_WS_PATH = '/ws/perception';

/**
 * 没能武装的原因（机器码；界面按码自己出文案）：
 * - unavailable：服务端没有感知网关 / 网关不支持喂音频（perception 插件未装载、老版本）；
 * - kws_not_running：唤醒词引擎没在跑（配置关了 / 模型缺失 / 启动失败 / 唤醒词列表为空），武装期间变成这样也会收到这一帧；
 * - feed_taken：已有另一路在喂（同一时刻只收一路）；
 * - session_active：此刻有语音会话在连 / 在跑（会话自己的上行在喂感知，不需要也不允许第二路）。
 */
export const PERCEPTION_FEED_IDLE_REASONS = ['unavailable', 'kws_not_running', 'feed_taken', 'session_active'] as const;
export const perceptionFeedIdleReasonSchema = z.enum(PERCEPTION_FEED_IDLE_REASONS);
export type PerceptionFeedIdleReason = z.infer<typeof perceptionFeedIdleReasonSchema>;

/** 连上后的第一帧：armed=true 才开始喂；armed=false 带原因，服务端随后关闭连接。 */
export const perceptionFeedReadyMessageSchema = z.object({
  type: z.literal('perception.ready'),
  armed: z.boolean(),
  reason: perceptionFeedIdleReasonSchema.optional(),
});
export type PerceptionFeedReadyMessage = z.infer<typeof perceptionFeedReadyMessageSchema>;

/** 唤醒词命中（只发给正在喂的那一路；有语音会话时不发）。 */
export const perceptionFeedWakeMessageSchema = z.object({
  type: z.literal('perception.wake'),
  /** 命中的唤醒词原文（perception.keywords 里的一项）。 */
  keyword: z.string(),
  /** epoch ms。 */
  ts: z.number().int().nonnegative(),
});
export type PerceptionFeedWakeMessage = z.infer<typeof perceptionFeedWakeMessageSchema>;

export const perceptionFeedServerMessageSchema = z.discriminatedUnion('type', [
  perceptionFeedReadyMessageSchema,
  perceptionFeedWakeMessageSchema,
]);
export type PerceptionFeedServerMessage = z.infer<typeof perceptionFeedServerMessageSchema>;
