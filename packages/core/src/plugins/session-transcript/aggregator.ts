/**
 * 会话转写的回合聚合（纯逻辑，不碰库）：吃发往浏览器的交互帧，按回合把增量拼成段落，段落收束时交给 sink 落一行。
 *
 * 段落与边界（不是每个增量一行）：
 * - 助手口播（transcript.delta role=assistant）：一个 spoken turn 一行——unit.tick 的 lane 离开 speak/tool_call
 *   （turn_eos 后下一拍即 listen/think/muted）、用户打字插话（user typed）、打断（session.state.interrupted）、
 *   会话结束时收束；
 * - 用户：键入文字（source=typed）一条一行；语音识别（asr）相邻分段合并，直到模型开始回应（助手增量 /
 *   lane 变 speak/tool_call）、键入文字、间隔超过 10 秒或会话结束。语音识别总比说话晚到（录音收段后才送识别），
 *   所以它**不收束**正在说的助手段（否则助手一句话被切成两行、用户的话夹在中间），用户行的时刻取录音段的起始时间
 *   （帧上的 startedAt，由插件按录音段补上；拿不到才用识别结果的到达时间）；
 * - 思考轨（transcript.think begin/delta/end，帧由打断线解码后转发；按 type 字符串识别）：begin→end 一段一行，
 *   缺 end 的在下一个 begin / 会话结束时收束；
 * - 系统提示：session.state 的 error（去重）、prompt.request（授权请求 / 后台提问）各一行。
 * - 语音识别行的 meta.utteranceIds 记下合并进来的录音段 id（插件按识别文本找回，见 index.ts withSpokenAt）。
 * 单段超过 16000 字提前落一行（meta.truncated），防无边界的长段撑爆内存。
 */
import { TRANSCRIPT_ASR_MERGE_GAP_MS, TRANSCRIPT_SEGMENT_MAX_CHARS } from '../../constants';
import type { SessionTranscriptRole, SessionTranscriptSource } from '@cpmo/protocol';

/** 发往浏览器的帧（宽松形状：只认 type 字符串，不依赖具体 schema——思考帧由其他模块定义）。 */
export interface TranscriptFrame {
  type: string;
  [key: string]: unknown;
}

/** 待落库的一行。 */
export interface TranscriptRowDraft {
  ts: number;
  role: SessionTranscriptRole;
  source: SessionTranscriptSource;
  text: string;
  unitIndex?: number;
  turnId?: string;
  meta?: Record<string, unknown>;
}

interface Segment {
  role: SessionTranscriptRole;
  source: SessionTranscriptSource;
  text: string;
  startTs: number;
  lastTs: number;
  unitIndex?: number;
  turnId?: string;
  meta: Record<string, unknown>;
}

export interface TranscriptAggregatorDeps {
  /** 段落收束：落一行（调用方负责 seq / 会话归属与写库）。 */
  sink: (row: TranscriptRowDraft) => void;
  /** 当前端到端回合 id（turn-trace；无则 undefined）。 */
  turnId?: () => string | undefined;
  now?: () => number;
}

/** 聚合器关心的帧类型（其余帧——音频、委派气泡、卡片等——直接忽略）。 */
export const TRANSCRIPT_FRAME_TYPES: ReadonlySet<string> = new Set([
  'transcript.delta',
  'transcript.think',
  'unit.tick',
  'session.state',
  'prompt.request',
]);

/** 口播已收束的 lane（turn_eos 后下一拍 speaking=false）。 */
const SPEECH_DONE_LANES: ReadonlySet<string> = new Set(['listen', 'muted', 'think']);
/** 模型已开始回应的 lane（用户语音分段不再合并）。 */
const MODEL_RESPONDING_LANES: ReadonlySet<string> = new Set(['speak', 'tool_call']);

const str = (value: unknown): string => (typeof value === 'string' ? value : '');
const finiteNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
const int = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

/** 语音识别分段拼接：两侧都是拉丁字母/数字时补空格，中文直接相接。 */
function joinSpeech(previous: string, next: string): string {
  return /[A-Za-z0-9]$/.test(previous) && /^[A-Za-z0-9]/.test(next) ? `${previous} ${next}` : `${previous}${next}`;
}

export class TranscriptAggregator {
  private assistant: Segment | undefined;
  private think: Segment | undefined;
  private user: Segment | undefined;
  private lastUnit: number | undefined;
  private lastError: string | undefined;
  private readonly now: () => number;

  constructor(private readonly deps: TranscriptAggregatorDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** 喂一帧（与本模块无关的帧立刻返回——音频帧每秒几十个，必须廉价）。 */
  observe(frame: TranscriptFrame): void {
    switch (frame.type) {
      case 'transcript.delta':
        this.onTranscriptDelta(frame);
        return;
      case 'transcript.think':
        this.onThink(frame);
        return;
      case 'unit.tick':
        this.onUnitTick(frame);
        return;
      case 'session.state':
        this.onSessionState(frame);
        return;
      case 'prompt.request':
        this.onPromptRequest(frame);
        return;
      default:
        return;
    }
  }

  /** 会话结束：收束全部未闭合段落（按开始时刻先后落库）。 */
  flushAll(): void {
    const open = [this.user, this.think, this.assistant].filter((segment): segment is Segment => segment !== undefined);
    this.user = undefined;
    this.think = undefined;
    this.assistant = undefined;
    for (const segment of open.sort((a, b) => a.startTs - b.startTs)) this.emit(segment);
  }

  // ─── 各帧 ──────────────────────────────────────────────────

  private onTranscriptDelta(frame: TranscriptFrame): void {
    const text = str(frame.text);
    if (text === '') return;
    const unitIndex = int(frame.unitIndex);
    if (frame.role === 'assistant') {
      this.flushUser(); // 模型开口：用户这一段说完了
      this.assistant = this.append(this.assistant, 'assistant', 'model', text, unitIndex);
      if (this.assistant.text.length >= TRANSCRIPT_SEGMENT_MAX_CHARS) this.flushAssistant({ truncated: true });
      return;
    }
    if (frame.role !== 'user') return;
    if (frame.source === 'typed') {
      this.flushAssistant(); // 打字插话：助手这一段到此为止
      this.flushUser();
      this.emit(this.open('user', 'typed', text, unitIndex));
      return;
    }
    // 语音识别（asr / 缺省）：结果晚到，不收束正在说的助手段；时刻取录音段起点（帧上没有就用到达时间）
    const now = this.now();
    const spokenAt = finiteNumber(frame.startedAt);
    if (this.user !== undefined && (this.user.source !== 'asr' || now - this.user.lastTs > TRANSCRIPT_ASR_MERGE_GAP_MS)) {
      this.flushUser();
    }
    if (this.user === undefined) {
      this.user = this.open('user', 'asr', text, unitIndex);
      if (spokenAt !== undefined) this.user.startTs = spokenAt;
      this.user.meta.segments = 1;
    } else {
      this.user.text = joinSpeech(this.user.text, text);
      this.user.lastTs = now;
      if (spokenAt !== undefined && spokenAt < this.user.startTs) this.user.startTs = spokenAt;
      this.user.meta.segments = Number(this.user.meta.segments ?? 1) + 1;
    }
    // 合并进本行的录音段（插件按识别文本找回；找不到的分段不记）
    const utteranceId = str(frame.utteranceId);
    if (utteranceId !== '') {
      const ids = Array.isArray(this.user.meta.utteranceIds) ? (this.user.meta.utteranceIds as string[]) : [];
      if (!ids.includes(utteranceId)) this.user.meta.utteranceIds = [...ids, utteranceId];
    }
    if (this.user.text.length >= TRANSCRIPT_SEGMENT_MAX_CHARS) this.flushUser({ truncated: true });
  }

  private onThink(frame: TranscriptFrame): void {
    const text = str(frame.text) || str(frame.delta);
    const unitIndex = int(frame.unitIndex);
    if (frame.phase === 'begin') {
      if (this.think !== undefined) this.flushThink({ unterminated: true });
      this.think = this.open('think', 'think', text, unitIndex);
      return;
    }
    if (text !== '') {
      this.think = this.append(this.think, 'think', 'think', text, unitIndex);
      if (this.think.text.length >= TRANSCRIPT_SEGMENT_MAX_CHARS) {
        this.flushThink({ truncated: true });
        return;
      }
    }
    if (frame.phase === 'end') this.flushThink();
  }

  private onUnitTick(frame: TranscriptFrame): void {
    const unitIndex = int(frame.unitIndex);
    if (unitIndex !== undefined) this.lastUnit = unitIndex;
    const lane = str(frame.lane);
    if (this.assistant !== undefined && SPEECH_DONE_LANES.has(lane)) this.flushAssistant();
    if (this.user !== undefined && MODEL_RESPONDING_LANES.has(lane)) this.flushUser();
  }

  private onSessionState(frame: TranscriptFrame): void {
    if (frame.interrupted === true) this.flushAssistant({ interrupted: true });
    const error = str(frame.error);
    if (error === '') {
      this.lastError = undefined;
      return;
    }
    if (error === this.lastError) return; // 同一报错重复下发只记一次
    this.lastError = error;
    this.flushAll();
    this.emit(this.open('system', 'notice', error, undefined, { ...(typeof frame.errorKind === 'string' ? { errorKind: frame.errorKind } : {}) }));
  }

  private onPromptRequest(frame: TranscriptFrame): void {
    const prompt = frame.prompt as Record<string, unknown> | undefined;
    if (prompt === undefined || prompt === null || typeof prompt !== 'object') return;
    const text =
      prompt.kind === 'authorize'
        ? `【授权请求】${str(prompt.notice) !== '' ? `${str(prompt.notice)}；` : ''}${str(prompt.action)}`
        : prompt.kind === 'question'
          ? `【后台提问】${str(prompt.question)}`
          : '';
    if (text === '' || text.endsWith('】')) return;
    this.emit(
      this.open('system', 'notice', text, undefined, {
        promptId: str(prompt.id),
        kind: str(prompt.kind),
        ...(typeof prompt.taskId === 'string' ? { taskId: prompt.taskId } : {}),
      }),
    );
  }

  // ─── 段落 ──────────────────────────────────────────────────

  private open(
    role: SessionTranscriptRole,
    source: SessionTranscriptSource,
    text: string,
    unitIndex: number | undefined,
    meta: Record<string, unknown> = {},
  ): Segment {
    const now = this.now();
    const unit = unitIndex ?? this.lastUnit;
    const turnId = this.deps.turnId?.();
    return {
      role,
      source,
      text,
      startTs: now,
      lastTs: now,
      ...(unit !== undefined ? { unitIndex: unit } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      meta,
    };
  }

  private append(
    segment: Segment | undefined,
    role: SessionTranscriptRole,
    source: SessionTranscriptSource,
    text: string,
    unitIndex: number | undefined,
  ): Segment {
    if (segment === undefined) return this.open(role, source, text, unitIndex);
    segment.text += text;
    segment.lastTs = this.now();
    return segment;
  }

  private flushAssistant(meta?: Record<string, unknown>): void {
    const segment = this.assistant;
    this.assistant = undefined;
    if (segment !== undefined) this.emit(segment, meta);
  }

  private flushUser(meta?: Record<string, unknown>): void {
    const segment = this.user;
    this.user = undefined;
    if (segment !== undefined) this.emit(segment, meta);
  }

  private flushThink(meta?: Record<string, unknown>): void {
    const segment = this.think;
    this.think = undefined;
    if (segment !== undefined) this.emit(segment, meta);
  }

  private emit(segment: Segment, extra?: Record<string, unknown>): void {
    const text = segment.role === 'think' ? segment.text.trim() : segment.text;
    if (text.trim() === '') return; // 空段（如只有 begin/end 的思考）不落
    const meta: Record<string, unknown> = { ...segment.meta, ...extra };
    if (segment.lastTs > segment.startTs) meta.endTs = segment.lastTs;
    this.deps.sink({
      ts: segment.startTs,
      role: segment.role,
      source: segment.source,
      text,
      ...(segment.unitIndex !== undefined ? { unitIndex: segment.unitIndex } : {}),
      ...(segment.turnId !== undefined ? { turnId: segment.turnId } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    });
  }
}
