/**
 * 会话回放数据面（任务过程全持久化：重启 / 对话结束后都能回放）。
 *
 * - GET /api/v1/sessions/:id/transcript?after=<id>&limit=<≤1000>
 *   会话转写：按回合聚合的用户（键入 / 语音识别）、助手口播、思考轨、系统提示，一回合一段落一行
 *   （不是每个增量一行）。
 * - GET /api/v1/sessions/:id/task-events?after=<id>&limit=<≤1000>
 *   本会话全部后台任务的事件流（进度 / 工具调用 / 工具结果 / 模型文本 / 推理内容 / 追加指令…）。
 *
 * 两个接口都按行 id 升序；`next` = 本页最后一行 id（没有新行时回传 after 原值），
 * 调用方拿它作下一次的 after 继续翻页 / 增量轮询。
 * 会话 id 即 /sessions/:id 的 core 会话 id（sess_*）——同一段对话浏览器侧的 interaction-* 台账
 * 已在服务端归并到它名下，前端不需要换算。
 */
import type { BrainTaskMessage } from './admin-write';

/** 回放接口单页上限。 */
export const SESSION_REPLAY_MAX_LIMIT = 1_000;
/** 回放接口缺省页大小。 */
export const SESSION_REPLAY_DEFAULT_LIMIT = 500;

/** 转写行角色：user=用户 / assistant=语音模型口播 / think=语音模型思考轨 / system=系统提示（报错、授权请求等）。 */
export type SessionTranscriptRole = 'user' | 'assistant' | 'think' | 'system';

/**
 * 转写行来源：typed=键入文字 / asr=语音识别 / model=模型口播 / think=模型思考 / notice=系统提示 /
 * vision=照片内容描述（任务模型看图生成，role=system，meta.photoId 指向照片库）。
 */
export type SessionTranscriptSource = 'typed' | 'asr' | 'model' | 'think' | 'notice' | 'vision';

/** 一行会话转写（一回合 / 一段思考 / 一条提示）。 */
export interface SessionTranscriptItem {
  /** 行 id（全库自增；翻页游标）。 */
  id: number;
  /** 会话内序号（1 起，按落库先后）。 */
  seq: number;
  /** 该段开始时刻（ms）。 */
  ts: number;
  role: SessionTranscriptRole;
  source: SessionTranscriptSource;
  text: string;
  /** 该段开始时所在的 unit 序号（双工 1 秒一拍）。 */
  unitIndex?: number;
  /** 所属回合（端到端回合 trace 的 turnId，可在 /traces/:id 查时延拆解）；不在回合内缺省。 */
  turnId?: string;
  /**
   * 附加信息（有才带）：endTs=该段最后一个增量时刻；interrupted=口播被用户打断；
   * segments=合并的语音识别分段数；truncated=单段超长被分行；utteranceIds=语音识别行对应的录音段 id；
   * photoId / captionError=照片描述行对应的照片与描述失败原因。
   */
  meta?: Record<string, unknown>;
}

export interface SessionTranscriptPage {
  sessionId: string;
  items: SessionTranscriptItem[];
  /** 本页最后一行 id；没有新行时回传 after 原值。 */
  next: number;
}

/** 会话任务事件：任务中间消息 + 行 id / 归属（content 为库内版本，≤8KB）。 */
export type SessionTaskEventItem = BrainTaskMessage & {
  /** 行 id（全库自增；翻页游标）。 */
  id: number;
  taskId: string;
  sessionId: string;
};

export interface SessionTaskEventPage {
  sessionId: string;
  items: SessionTaskEventItem[];
  /** 本页最后一行 id；没有新行时回传 after 原值。 */
  next: number;
}

/** admin-server 面向会话回放的网关（由 @cpmo/core 实现并注入；直接读落库数据，进程重启后照常可查）。 */
export interface SessionReplayGateway {
  /** 会话转写（id > after，升序，limit 缺省 500、上限 1000）。 */
  transcript(sessionId: string, after?: number, limit?: number): SessionTranscriptPage;
  /** 会话任务事件（id > after，升序，limit 缺省 500、上限 1000）。 */
  taskEvents(sessionId: string, after?: number, limit?: number): SessionTaskEventPage;
}
