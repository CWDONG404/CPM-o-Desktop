/**
 * 记忆策略共享类型：时间线行（压缩输入 / 最近原文）、结构化记忆（压缩产物）、策略接口。
 */
import type { RotationStrategy, RotationTrigger } from '@cpmo/protocol';

/** 时间线行的种类（§4.1 行格式）。 */
export type TimelineKind = 'user_speech' | 'user_typed' | 'assistant' | 'tool_call' | 'tool_result' | 'task' | 'card';

export interface TimelineLine {
  /** 服务端时刻（ms）。 */
  ts: number;
  kind: TimelineKind;
  /** 正文（已按各类上限截断）。 */
  text: string;
  /** 工具名（tool_call / tool_result）。 */
  name?: string;
  /** 后台任务 id（task）。 */
  taskId?: string;
}

export interface Timeline {
  lines: TimelineLine[];
  /** 用户原话行数（0 → 切换记录标 transcriptMissing）。 */
  userLines: number;
  /** 本次读到的 session_transcript 最大行 id（下次按「id 之后」接着读，迟到的识别结果不丢）。 */
  lastTranscriptId: number;
}

/** 一条结构化记忆事件（压缩产物；跨代同池参与选择）。 */
export interface MemoryEvent {
  id: string;
  /** 产出该事件的代次。 */
  generation: number;
  title: string;
  content: string;
  /** 相对会话开始的秒数。 */
  startSec: number;
  endSec: number;
  /** 与数字、名字、时间、承诺有关的用户原话片段。 */
  quotes: string[];
}

export interface StructuredMemory {
  summary: string;
  events: MemoryEvent[];
  preferences: string[];
  commitments: string[];
  openTopics: string[];
}

export interface CompressInput {
  sessionId: string;
  generation: number;
  /** core 会话开始时刻（相对时间基准，跨代不变）。 */
  startedAt: number;
  windowFromTs: number;
  windowToTs: number;
  /** 冻结的压缩窗口时间线。 */
  timeline: Timeline;
  /** 上一代结构化记忆（供合并去重；无则 undefined）。 */
  previous?: StructuredMemory;
  trigger: RotationTrigger;
  /** 事件数量上限（按记忆预算推）。 */
  maxEvents: number;
  signal?: AbortSignal;
}

export interface CompressOutput {
  /** 结构化记忆；recent 策略不产出（undefined = 沿用上一代记忆块原样）。 */
  memory?: StructuredMemory;
  /** 压缩用的模型名（recent 为空串）。 */
  model: string;
}

export interface MemoryStrategy {
  readonly name: RotationStrategy;
  compress(input: CompressInput): Promise<CompressOutput>;
}
