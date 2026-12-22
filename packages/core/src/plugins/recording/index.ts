/**
 * recording 插件 —— 对话音频落库（仿 Go 版服务端 VoiceUtterance 的会话观测能力）。
 *
 * - utterances 表每段一行（sqlite v11）；音频存 data/recordings/<sessionId>/<uttId>.wav
 *   （user 16kHz / assistant 24kHz，PCM16 + 44 字节 RIFF 头，见 wav.ts）；
 * - 用户侧：能量 VAD 简易分段（连续 ≥openMs 超阈值开段、≥closeMs 静音收段，
 *   阈值/时长走配置；复用 o5-adapter pcm16RmsDb，见 vad.ts）；
 * - 助手侧：按 spoken turn 聚合，一个回合一行（guidebook ch2：`<|spoken_slot_eos|>` 只是本 unit 的片段结束、turn 未结束，
 *   slot_eos 不收；turn_eos / 让位（没有 turn_eos 就转 listen）/ 用户打断 / 会话结束才收），text 取该回合
 *   transcript.delta 拼接（text_source=model），turn 列记交互桥的口播回合号；回合进行中用户开口（VAD 开段）先把
 *   前半段落一行，同一回合后面的口播另起一行（回放顺序「AI 前半 → 用户 → AI 后半」，与实时视图一致）；
 *   收段时只有音频没有文字的那一截（TTS 音频尾巴）并回所属回合最近落库的那一行，不另起空文字行；
 *   老版本落的行（turn 为 NULL、一拍一行）在查询时按 wire 台账的 turn_eos / 让位推回合号（读时标注不写库，turn-infer.ts）；
 * - ASR 回填：用户段收段后 text 为空且 asr.enabled → 异步转写回填
 *   （text_source=asr，本机自启或外部服务都一样），失败静默降级 text_source=none；
 * - 两遍式临时字（asr.streaming）：VAD 开段即生成录音段 id（= 收段后落库的 utterances.id），开段音频 + 段内每块交给
 *   asr.streamBegin / streamAudio、收段 streamEnd；流式的临时全文经 onUserPartial 交给交互桥（transcript.partial），
 *   定稿（onUserTranscript，带同一个 utteranceId）原位替换；这一段没有定稿（无语音 / 失败）时发 discard 让界面撤掉临时字；
 *   建会话态 / 会话结束时通知 asr（本机方式据此预热模型、会话结束后才允许空闲释放）；
 * - 声纹锁（ctx.speakerLock 可选）：VAD 收段后、落库之前门控——在门控时（mode≠off 且模型就绪）异步判定，enforce 模式下
 *   非主人整段静默丢弃（不落库、不转写、不开回合锚点，出过临时字的撤掉）；没在门控 / 缺席 / 判定失败或超时 → 照常落库；
 * - 环形保留：recordings 总量上限可配（默认 500MB），超限删最旧会话目录 + 行；
 * - 旁路纪律：本插件全部入口 try/catch 自吞（interaction-bridge 调用侧再兜一层），
 *   任何失败绝不反噬音频时钟；
 * - RecordingGateway：admin-server 注入（listUtterances / audioFilePath 防穿越）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import { contentLabellingEnabled, contentProvenance, INPUT_SAMPLE_RATE, OUTPUT_SAMPLE_RATE, type ContentProvenance, type RecordingGateway, type UtteranceItem, type UtteranceRole, type UtteranceTextSource } from '@cpmo/protocol';
import {
  RECORDINGS_ROOT,
  RECORDING_DEFAULT_MAX_TOTAL_MB,
  RECORDING_DEFAULT_VAD_CLOSE_MS,
  RECORDING_DEFAULT_VAD_OPEN_MS,
  RECORDING_DEFAULT_VAD_THRESHOLD_DB,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { inferTurnsFromLedger } from './turn-infer';
import { VadSegmenter } from './vad';
import { writePcm16Wav } from './wav';
import { readLabelledRecording } from '../../services/content-label';
// 类型侧引入以激活 Context 模块增强（ctx.asr 可选回填 / ctx.turnTrace 回合锚点）
import type {} from '../asr';
import type {} from '../interaction-bridge';
// ctx.speakerLock 可选：VAD 收段后的声纹门控（enforce + 非主人 → 静默丢段）
import type {} from '../speaker-lock';
import type {} from '../turn-trace';

// 类型侧引入以激活 Context 模块增强（ctx.sessionRotation 可选：写录音段时的代次）
import type {} from '../session-rotation';

declare module 'cordis' {
  interface Context {
    recording: RecordingCenter;
  }
}

export { VadSegmenter, type VadOptions, type VadSegment } from './vad';
export { pcm16WavBytes, writePcm16Wav } from './wav';

const BYTES_PER_SAMPLE = 2;
const MB = 1024 * 1024;
/**
 * 声纹判定最多等多久（ms）：首段要冷启动 worker（加载上限 10 秒）再出向量；超时按放行落库，绝不因为声纹锁卡住吞掉用户的话。
 */
const SPEAKER_DECIDE_TIMEOUT_MS = 15_000;
/** 记住多少个已定稿 / 已撤销的录音段 id（迟到临时字的过滤窗口）。 */
const SETTLED_MAX = 256;
/** 老会话按台账推出的回合号缓存几场（回放视图每 3 秒轮询一次 utterances；老会话已结束，行与台账都不再变）。 */
const INFERRED_TURNS_CACHE_MAX = 32;

export const recordingConfigSpec = defineConfigSpec({
  namespace: 'recording',
  label: '对话录音',
  description:
    '会话内逐段音频落库（utterances 表 + data/recordings/ WAV）：用户侧能量 VAD 分段、助手侧 spoken turn 聚合。会话页「对话」tab 数据源。',
  schema: z.object({
    vadThresholdDb: z.number(),
    vadOpenMs: z.number().int().positive(),
    vadCloseMs: z.number().int().positive(),
    maxTotalMb: z.number().positive(),
  }),
  defaults: {
    vadThresholdDb: RECORDING_DEFAULT_VAD_THRESHOLD_DB,
    vadOpenMs: RECORDING_DEFAULT_VAD_OPEN_MS,
    vadCloseMs: RECORDING_DEFAULT_VAD_CLOSE_MS,
    maxTotalMb: RECORDING_DEFAULT_MAX_TOTAL_MB,
  },
  uiHints: {
    vadThresholdDb: {
      label: 'VAD 阈值（dBFS）',
      help: '用户侧有声判定阈值（RMS ≥ 阈值判有声）。默认 -45；环境噪声大可调高（如 -40）。变更下次会话生效。',
      tier: 'advanced',
    },
    vadOpenMs: { label: '开段时长（ms）', help: '连续有声 ≥ 此时长开段。默认 500。变更下次会话生效。', tier: 'advanced' },
    vadCloseMs: { label: '收段静音（ms）', help: '段内连续静音 ≥ 此时长收段。默认 800。变更下次会话生效。', tier: 'advanced' },
    maxTotalMb: {
      label: '录音总量上限（MB）',
      help: '环形保留：recordings 目录总量超限时删最旧会话目录及其 utterances 行。默认 500。',
      tier: 'common',
    },
  },
});

/** 插件级注入项（不进配置面、不对用户可见；测试用）。 */
export interface RecordingPluginConfig {
  /** 录音根目录（测试指到临时目录；缺省 data/recordings）。 */
  recordingsRoot?: string;
  /**
   * 助手录音要不要写来源标识（WAV 的 aigl 块：落盘时写、下载时补），缺省取发行口径
   * （@cpmo/protocol release-profile.ts）。显式传值只为测试能同时覆盖两种发行版——
   * 产品面没有、也不许有关闭标识的用户设置（见 docs/2026-12-16-合规文案与标识实施说明.md）。
   */
  contentLabelling?: boolean;
}

interface UtteranceRow {
  id: string;
  session_id: string;
  role: string;
  started_at: number;
  duration_ms: number;
  audio_path: string;
  text: string;
  text_source: string;
  unit_from: number | null;
  unit_to: number | null;
  turn: number | null;
}

/** 助手当前口播段（同一 spoken turn 的连续口播）。 */
interface AssistantSegment {
  pcm: Buffer[];
  text: string[];
  startedAt: number;
  unitFrom: number | null;
  /** 所属口播回合号（交互桥 assistantTurn；调用方不给 = undefined，按收束信号切段）。 */
  turn: number | undefined;
}

/** 最近落库的一行助手口播：只为接 TTS 音频尾巴（只有音频没有文字的那一截并回这一行）。 */
interface PersistedAssistant {
  id: string;
  turn: number | undefined;
  /** 该行已落盘的全部 PCM（接尾巴时整段重写 WAV）。 */
  pcm: Buffer;
  audioPath: string;
  /** 这一行落库之后用户开过口（VAD 开段）：别的回合的尾巴不再并回来（会越过用户那句话）。 */
  userSpokeSince: boolean;
}

/** 用户语音定稿（ASR 回填成功）：utteranceId = 录音段 id。 */
export interface UserTranscriptEvent {
  sessionId: string;
  text: string;
  ts: number;
  utteranceId?: string;
}

/** 用户说话期间的临时字（两遍式第一遍）；discard=true：这一段不会有定稿，撤掉临时字。 */
export interface UserPartialEvent {
  sessionId: string;
  utteranceId: string;
  text: string;
  discard?: boolean;
}

/** 每会话录音状态（VAD 分段器 + 助手 turn 聚合缓冲）。 */
interface SessionRecordingState {
  vad: VadSegmenter;
  /** VAD 开段瞬间捕获（收段落库时使用）。 */
  userOpenAt: number | undefined;
  userUnitFrom: number | null;
  /** 当前用户段的录音段 id（开段时生成，收段落库用同一个）。 */
  userUttId: string | undefined;
  /** 当前用户段在出临时字（asr.streamBegin 返回 true）。 */
  userStreaming: boolean;
  /** 助手当前口播段（audio.out / transcript.delta 起聚合；undefined = 没有在聚合的段）。 */
  assistant: AssistantSegment | undefined;
  /** 最近落库的一行助手口播（接 TTS 音频尾巴用）。 */
  lastAssistant: PersistedAssistant | undefined;
  /** 最近一次 unit.tick 的 unit 序号（段起止归属用）。 */
  lastUnitIndex: number | null;
}

export class RecordingCenter extends ConfigurablePlugin<typeof recordingConfigSpec.schema> {
  private readonly userTranscriptHandlers = new Set<(event: UserTranscriptEvent) => void>();
  private readonly userPartialHandlers = new Set<(event: UserPartialEvent) => void>();
  /**
   * 已有定稿 / 已撤销的录音段：之后到的临时字一律丢弃（离线模型可能比流式收尾还快——迟到的临时字不能把定稿盖回去，
   * 撤销之后的临时字也不能在界面上复活一个永远等不到定稿的气泡）。只留最近 SETTLED_MAX 个。
   */
  private readonly settledUtterances = new Set<string>();
  private readonly root: string;
  /** 本发行写不写来源标识（见 RecordingPluginConfig.contentLabelling）。 */
  private readonly contentLabelling: boolean;
  private readonly sessions = new Map<string, SessionRecordingState>();
  /** 老会话按台账推出的回合号（会话 id → 待推行的签名 + 行 id → 回合号；最近用到的在后）。 */
  private readonly inferredTurns = new Map<string, { signature: string; turns: Map<string, number> }>();
  /** 会话 → 已发出、尚未定稿（成功 / 失败）的 ASR 回填数（会话切换前 drainTranscripts 据此等待）。 */
  private readonly pendingAsr = new Map<string, number>();
  /** 会话 → 等待 pendingAsr 归零的唤醒函数。 */
  private readonly drainWaiters = new Map<string, Set<() => void>>();

  constructor(ctx: Context, options: RecordingPluginConfig = {}) {
    super(ctx, recordingConfigSpec);
    this.root = path.resolve(options.recordingsRoot ?? RECORDINGS_ROOT);
    this.contentLabelling = options.contentLabelling ?? contentLabellingEnabled();
    ctx.on('dispose', () => {
      for (const sessionId of [...this.sessions.keys()]) this.endSession(sessionId);
    });
  }

  /** 录音根目录（测试断言用）。 */
  get recordingsRoot(): string {
    return this.root;
  }

  /**
   * 这一段落盘时带不带来源标识：助手段 + 本发行写标识才带，否则 undefined（WAV 不加 aigl 块）。
   * 用户段在任何发行版下都不带——标识是给 AI 生成内容的。
   */
  private provenanceFor(role: UtteranceRole, contentId: string, sessionId: string): ContentProvenance | undefined {
    if (!this.contentLabelling || role !== 'assistant') return undefined;
    return contentProvenance(contentId, 'ai_generated', sessionId);
  }

  // ── interaction-bridge 喂入面（全部旁路纪律：try/catch 自吞） ──

  /** 用户上行 PCM16（16kHz s16le）；VAD 状态机推进，收段落库。 */
  feedUserAudio(sessionId: string, pcm16: Uint8Array): void {
    if (!this.enabled) return;
    try {
      const state = this.stateOf(sessionId);
      const wasOpen = state.vad.isOpen;
      state.vad.push(pcm16);
      // 段内的块（开段那一块已随 opening 交出去，收段那一块是静音尾）：喂给流式出临时字
      if (wasOpen && state.vad.isOpen && state.userStreaming && state.userUttId !== undefined) this.ctx.asr?.streamAudio?.(state.userUttId, pcm16);
    } catch {
      // 旁路纪律：录音失败绝不反噬音频时钟
    }
  }

  /** 用户语音 ASR 完成通知（定稿，带录音段 id）：供交互桥把文字发布到 Fork；不改变录音主链路。 */
  onUserTranscript(handler: (event: UserTranscriptEvent) => void): () => void {
    this.userTranscriptHandlers.add(handler);
    return () => this.userTranscriptHandlers.delete(handler);
  }

  /** 用户说话期间的临时字 / 撤销（两遍式第一遍）：供交互桥下发 transcript.partial。 */
  onUserPartial(handler: (event: UserPartialEvent) => void): () => void {
    this.userPartialHandlers.add(handler);
    return () => this.userPartialHandlers.delete(handler);
  }

  /**
   * 助手下行口播 PCM16（24kHz s16le）：并进当前口播段（没有就开一段）。
   * turn = 交互桥的口播回合号（随 audio.out 下发的那个）：与在聚合的段不同 = 上一回合没等到收束信号，先把它收掉再开新段。
   */
  feedAssistantAudio(sessionId: string, pcm16: Uint8Array, turn?: number): void {
    if (!this.enabled) return;
    try {
      const state = this.stateOf(sessionId);
      this.assistantSegment(sessionId, state, turn).pcm.push(Buffer.from(pcm16));
    } catch {
      // 旁路纪律
    }
  }

  /** 助手 transcript.delta 拼接（text_source=model）；turn 同 feedAssistantAudio。纯文字段（音频没到 / 没开音频）收束时 duration=0。 */
  feedAssistantText(sessionId: string, text: string, turn?: number): void {
    if (!this.enabled || text === '') return;
    try {
      const state = this.stateOf(sessionId);
      this.assistantSegment(sessionId, state, turn).text.push(text);
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 助手口播段收束：turn_eos、让位（没有 turn_eos 就转 listen）、用户打断时由交互桥调用；会话结束时 endSession 调用。
   * slot_eos 不要调：那只是本 unit 的片段结束，turn 还在继续（调了就会一拍一行，回放成一串碎气泡）。
   */
  endAssistantTurn(sessionId: string): void {
    try {
      const state = this.sessions.get(sessionId);
      if (state !== undefined) this.closeAssistant(sessionId, state);
    } catch {
      // 旁路纪律
    }
  }

  /** unit.tick 序号（段起止归属；先于首帧音频到达时也建态）。 */
  noteUnit(sessionId: string, unitIndex: number): void {
    if (!this.enabled) return;
    try {
      this.stateOf(sessionId).lastUnitIndex = unitIndex;
    } catch {
      // 旁路纪律
    }
  }

  /** 切换模型前收段并等待已接收音频的转写；不结束逻辑录音会话。调用方负责超时。 */
  async flushForHandoff(sessionId: string): Promise<void> {
    this.sessions.get(sessionId)?.vad.flush();
    this.endAssistantTurn(sessionId);
    await this.drainTranscripts(sessionId);
  }

  /** 会话结束：VAD 未收段强制收掉、助手 turn 收束、状态清理。 */
  endSession(sessionId: string): void {
    try {
      const state = this.sessions.get(sessionId);
      if (!state) return;
      state.vad.flush();
      this.endAssistantTurn(sessionId);
      this.sessions.delete(sessionId);
    } catch {
      this.sessions.delete(sessionId);
    }
    // 本机转写：会话结束不再拦着空闲释放模型（asr 内部自吞异常）
    this.ctx.asr?.noteSessionEnded?.(sessionId);
    // 声纹锁：释放该会话的主人声纹（旁路，缺席静默）
    try {
      this.ctx.speakerLock?.endSession(sessionId);
    } catch {
      // 旁路纪律
    }
  }

  /**
   * 会话被删除（utterances 行与录音目录已由交互桥删掉）后丢弃这些会话的录音状态：不收段、不落库（endSession 会把
   * 未收的段落成新行，让已删的会话「复活」）。在途的 ASR 回填之后只会 UPDATE 一条已不存在的行，是空操作。
   */
  forgetSessions(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.sessions.delete(sessionId);
      this.inferredTurns.delete(sessionId);
    }
  }

  // ── 查询面（RecordingGateway） ──

  listUtterances(sessionId: string): UtteranceItem[] {
    const rows = this.ctx.sqlite.db
      .prepare(
        `SELECT id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, turn
         FROM utterances WHERE session_id = ? ORDER BY started_at ASC, id ASC`,
      )
      .all(sessionId) as UtteranceRow[];
    const inferred = this.inferTurns(sessionId, rows);
    return rows.map((row) => {
      const audioAbs = row.audio_path !== '' ? this.resolveAudioPath(row.audio_path) : undefined;
      return {
        id: row.id,
        sessionId: row.session_id,
        role: (row.role === 'assistant' ? 'assistant' : 'user') as UtteranceRole,
        startedAt: row.started_at,
        durationMs: row.duration_ms,
        text: row.text,
        textSource: (['model', 'asr', 'none'].includes(row.text_source) ? row.text_source : 'none') as UtteranceTextSource,
        unitFrom: row.unit_from,
        unitTo: row.unit_to,
        turn: row.turn ?? inferred.get(row.id) ?? null,
        hasAudio: audioAbs !== undefined && fs.existsSync(audioAbs),
        sampleRate: row.role === 'assistant' ? OUTPUT_SAMPLE_RATE : INPUT_SAMPLE_RATE,
      };
    });
  }

  /**
   * 老录音（turn 为 NULL 的助手行）按 wire 台账推回合号（读时标注，不写库；规则见 turn-infer.ts）。
   * 新录音每行都带回合号，不查台账；同一批待推行命中缓存也不查。推不出 / 出错返回空表，调用方原样给 NULL。
   */
  private inferTurns(sessionId: string, rows: readonly UtteranceRow[]): Map<string, number> {
    const pending = rows.filter((row) => row.role === 'assistant' && row.turn === null);
    if (pending.length === 0) return new Map();
    const signature = `${pending.length}:${pending[0]!.id}:${pending[pending.length - 1]!.id}`;
    const cached = this.inferredTurns.get(sessionId);
    if (cached !== undefined && cached.signature === signature) {
      this.inferredTurns.delete(sessionId);
      this.inferredTurns.set(sessionId, cached);
      return cached.turns;
    }
    const turns = inferTurnsFromLedger(
      this.ctx.sqlite.db,
      sessionId,
      pending.map((row) => ({ id: row.id, startedAt: row.started_at, text: row.text })),
    );
    this.inferredTurns.delete(sessionId);
    this.inferredTurns.set(sessionId, { signature, turns });
    if (this.inferredTurns.size > INFERRED_TURNS_CACHE_MAX) {
      const oldest = this.inferredTurns.keys().next().value;
      if (oldest !== undefined) this.inferredTurns.delete(oldest);
    }
    return turns;
  }

  /** utterance 音频文件绝对路径（防穿越：解析结果必须落在 recordings 根内且文件存在）。 */
  audioFilePath(uttId: string): string | undefined {
    const row = this.ctx.sqlite.db
      .prepare('SELECT audio_path FROM utterances WHERE id = ?')
      .get(uttId) as { audio_path: string } | undefined;
    if (!row || row.audio_path === '') return undefined;
    const abs = this.resolveAudioPath(row.audio_path);
    if (abs === undefined || !fs.existsSync(abs)) return undefined;
    return abs;
  }

  /**
   * Downloads include provenance even for recordings created before labelling shipped.
   * 不写标识的发行版原样回文件字节——「读不到文件就回 undefined」这条（admin-server 据此 503）不变。
   */
  audioFileBytes(uttId: string): Uint8Array | undefined {
    const file = this.audioFilePath(uttId);
    if (file === undefined) return undefined;
    const row = this.ctx.sqlite.db.prepare('SELECT role, session_id FROM utterances WHERE id = ?').get(uttId) as { role: string; session_id: string } | undefined;
    if (row === undefined) return undefined;
    return readLabelledRecording(file, row.role, uttId, row.session_id, this.contentLabelling);
  }

  /** 相对路径 → 根内绝对路径（越界回 undefined）。 */
  private resolveAudioPath(relative: string): string | undefined {
    const abs = path.resolve(this.root, relative);
    return abs === this.root || abs.startsWith(this.root + path.sep) ? abs : undefined;
  }

  // ── 内部：分段器/落库/保留 ──

  private stateOf(sessionId: string): SessionRecordingState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const { vadThresholdDb, vadOpenMs, vadCloseMs } = this.config;
    const state: SessionRecordingState = {
      vad: undefined as unknown as VadSegmenter,
      userOpenAt: undefined,
      userUnitFrom: null,
      userUttId: undefined,
      userStreaming: false,
      assistant: undefined,
      lastAssistant: undefined,
      lastUnitIndex: null,
    };
    state.vad = new VadSegmenter(
      { thresholdDb: vadThresholdDb, openMs: vadOpenMs, closeMs: vadCloseMs, sampleRate: INPUT_SAMPLE_RATE },
      {
        onOpen: (opening) => {
          // 用户插话：助手还在说的这一回合先把前半段落一行（同一回合后面的口播另起一行），回放顺序与实时视图一致
          this.closeAssistant(sessionId, state);
          if (state.lastAssistant !== undefined) state.lastAssistant.userSpokeSince = true;
          state.userOpenAt = Date.now();
          state.userUnitFrom = state.lastUnitIndex;
          const uttId = crypto.randomUUID();
          state.userUttId = uttId;
          state.userStreaming = this.beginPartial(sessionId, uttId, opening);
        },
        onSegment: (segment) => {
          const startedAt = state.userOpenAt ?? Date.now();
          const durationMs = Math.round((segment.pcm.length / BYTES_PER_SAMPLE / INPUT_SAMPLE_RATE) * 1_000);
          const uttId = state.userUttId ?? crypto.randomUUID();
          const streamed = state.userStreaming;
          // 段的归属在收段这一刻定下（声纹判定是异步的，判完时下一段可能已经开了）
          const unitFrom = state.userUnitFrom;
          const unitTo = state.lastUnitIndex;
          state.userUttId = undefined;
          state.userStreaming = false;
          state.userOpenAt = undefined;
          if (streamed) this.ctx.asr?.streamEnd?.(uttId);
          const keep = (): void => {
            this.persistUtterance(sessionId, {
              id: uttId,
              streamed,
              role: 'user',
              pcm: segment.pcm,
              sampleRate: INPUT_SAMPLE_RATE,
              startedAt,
              text: '',
              textSource: 'none',
              unitFrom,
              unitTo,
            });
            // 端到端回合锚点：用户说完（VAD 收段）即开新回合（turn-trace 内部
            // 只认已注册的 core 会话并自吞异常——旁路纪律，绝不反噬音频时钟）
            this.ctx.turnTrace?.noteUserSpeechEnd(sessionId, startedAt + durationMs, {
              speechMs: durationMs,
              ...(unitFrom !== null ? { unitFrom } : {}),
              ...(unitTo !== null ? { unitTo } : {}),
            });
          };
          // enforce 模式判为非主人：整段静默丢弃——不落库、不转写、不开回合锚点；出过临时字的撤掉
          const drop = (): void => {
            if (streamed) this.notifyPartial({ sessionId, utteranceId: uttId, text: '', discard: true });
          };
          this.gateUserSegment(sessionId, segment.pcm, durationMs, keep, drop);
        },
      },
    );
    this.sessions.set(sessionId, state);
    // 本机转写：会话开始即预热模型（worker 线程里加载，第一句话不吃冷启动），会话期间常驻（asr 内部自吞异常）
    this.ctx.asr?.noteSessionActive?.(sessionId);
    // 声纹锁：有会话时它的模型下载限速（旁路，缺席静默）
    try {
      this.ctx.speakerLock?.noteSessionActive?.(sessionId);
    } catch {
      // 旁路纪律
    }
    return state;
  }

  /**
   * 声纹门控（speakerLock 可选）：没装 / 没在门控（停用、mode=off、模型未就绪）→ 同步 keep，与没有声纹锁时完全一样；
   * 门控中 → 异步判定（worker 线程出向量，不占音频时钟）：enforce + 非主人 → drop，其余 keep；
   * 判定抛错 / 超时（SPEAKER_DECIDE_TIMEOUT_MS）→ keep——旁路纪律：声纹锁任何失败都不能吞掉用户的话。
   */
  private gateUserSegment(sessionId: string, pcm: Buffer, durationMs: number, keep: () => void, drop: () => void): void {
    const lock = this.ctx.speakerLock;
    let gating = false;
    try {
      gating = lock !== undefined && lock.gating;
    } catch {
      gating = false;
    }
    if (!gating || lock === undefined) {
      keep();
      return;
    }
    let settled = false;
    // 判定中的段也算「已收段、尚未定稿」：会话切换前的 drainTranscripts 要等它（先 keep 让回填自己计数，再撤掉这一份）
    this.pendingAsr.set(sessionId, (this.pendingAsr.get(sessionId) ?? 0) + 1);
    const finish = (discard: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (discard) drop();
        else keep();
      } catch {
        // 旁路纪律
      }
      this.settleAsrPending(sessionId);
    };
    const timer = setTimeout(() => finish(false), SPEAKER_DECIDE_TIMEOUT_MS);
    timer.unref?.();
    try {
      lock.decideSegment(sessionId, pcm, durationMs / 1_000).then(
        (result) => finish(result.shouldDiscard === true),
        () => finish(false),
      );
    } catch {
      finish(false);
    }
  }

  /** 当前口播段：没有就开一段；回合号变了（上一回合没等到收束信号）先把上一段收掉再开。 */
  private assistantSegment(sessionId: string, state: SessionRecordingState, turn: number | undefined): AssistantSegment {
    const open = state.assistant;
    if (open !== undefined && (turn === undefined || open.turn === undefined || open.turn === turn)) {
      open.turn ??= turn;
      return open;
    }
    if (open !== undefined) this.closeAssistant(sessionId, state);
    const segment: AssistantSegment = { pcm: [], text: [], startedAt: Date.now(), unitFrom: state.lastUnitIndex, turn };
    state.assistant = segment;
    return segment;
  }

  /**
   * 收掉当前口播段：有文字就落一行（记下来供接尾巴）；只有音频没有文字（TTS 音频尾巴）就并回所属回合最近落库的那一行，
   * 并不回去（没有可并的行 / 中间隔着用户的话又不是同一回合）才单独落一行。永不抛错。
   */
  private closeAssistant(sessionId: string, state: SessionRecordingState): void {
    const segment = state.assistant;
    if (segment === undefined) return;
    state.assistant = undefined;
    try {
      const pcm = Buffer.concat(segment.pcm);
      const text = segment.text.join('');
      if (text === '' && pcm.length > 0 && this.appendTail(sessionId, state, segment.turn, pcm)) return;
      const saved = this.persistUtterance(sessionId, {
        role: 'assistant',
        pcm,
        sampleRate: OUTPUT_SAMPLE_RATE,
        startedAt: segment.startedAt,
        text,
        textSource: text !== '' ? 'model' : 'none',
        unitFrom: segment.unitFrom,
        unitTo: state.lastUnitIndex,
        turn: segment.turn ?? null,
      });
      if (saved !== undefined) state.lastAssistant = { id: saved.id, turn: segment.turn, pcm, audioPath: saved.audioPath, userSpokeSince: false };
    } catch {
      // 旁路纪律
    }
  }

  /** TTS 音频尾巴并回最近落库的助手行（同一回合；或不同回合但之后用户没开过口）：整段重写 WAV + 改时长 / unit_to。 */
  private appendTail(sessionId: string, state: SessionRecordingState, turn: number | undefined, tail: Buffer): boolean {
    const last = state.lastAssistant;
    if (last === undefined) return false;
    const sameTurn = turn !== undefined && turn === last.turn;
    if (!sameTurn && last.userSpokeSince) return false;
    try {
      // 行已被环形保留清掉：不再往它身上接（尾巴单独落一行），也不写出没有行的孤儿 WAV
      if (this.ctx.sqlite.db.prepare('SELECT 1 FROM utterances WHERE id = ?').get(last.id) === undefined) {
        state.lastAssistant = undefined;
        return false;
      }
      const pcm = Buffer.concat([last.pcm, tail]);
      const audioPath = last.audioPath !== '' ? last.audioPath : path.join(sessionId, `${last.id}.wav`);
      const durationMs = Math.round((pcm.length / BYTES_PER_SAMPLE / OUTPUT_SAMPLE_RATE) * 1_000);
      writePcm16Wav(path.join(this.root, audioPath), pcm, OUTPUT_SAMPLE_RATE, this.provenanceFor('assistant', last.id, sessionId));
      this.ctx.sqlite.db
        .prepare('UPDATE utterances SET duration_ms = ?, audio_path = ?, unit_to = COALESCE(?, unit_to) WHERE id = ?')
        .run(durationMs, audioPath, state.lastUnitIndex, last.id);
      last.pcm = pcm;
      last.audioPath = audioPath;
      this.enforceRetention();
      return true;
    } catch {
      return false;
    }
  }

  /** 开段：让 asr 开始出临时字（不出就返回 false）。临时字经 onUserPartial 交出去（旁路纪律：永不抛错）。 */
  private beginPartial(sessionId: string, utteranceId: string, opening: Buffer): boolean {
    try {
      const asr = this.ctx.asr;
      if (asr === undefined || typeof asr.streamBegin !== 'function') return false;
      return asr.streamBegin(utteranceId, opening, (text) => this.notifyPartial({ sessionId, utteranceId, text }));
    } catch {
      return false;
    }
  }

  private notifyPartial(event: UserPartialEvent): void {
    if (this.settledUtterances.has(event.utteranceId)) return;
    if (event.discard === true) this.settle(event.utteranceId);
    for (const handler of this.userPartialHandlers) {
      try {
        handler(event);
      } catch {
        // 旁路：消费者失败不影响录音
      }
    }
  }

  /** 记下这一段已有定稿 / 已撤销。 */
  private settle(utteranceId: string): void {
    this.settledUtterances.add(utteranceId);
    if (this.settledUtterances.size <= SETTLED_MAX) return;
    const oldest = this.settledUtterances.values().next().value;
    if (oldest !== undefined) this.settledUtterances.delete(oldest);
  }

  private persistUtterance(
    sessionId: string,
    utterance: {
      /** 录音段 id（用户段在开段时已生成；缺省现生成）。 */
      id?: string;
      /** 这一段出过临时字（定稿失败 / 无语音时要发撤销）。 */
      streamed?: boolean;
      role: UtteranceRole;
      pcm: Buffer;
      sampleRate: number;
      startedAt: number;
      text: string;
      textSource: UtteranceTextSource;
      unitFrom: number | null;
      unitTo: number | null;
      /** 助手段所属的口播回合号（用户段缺省 = NULL）。 */
      turn?: number | null;
    },
  ): { id: string; audioPath: string } | undefined {
    try {
      // 空 turn（无音频也无文字）不落行
      if (utterance.pcm.length === 0 && utterance.text === '') {
        if (utterance.streamed === true && utterance.id !== undefined) this.notifyPartial({ sessionId, utteranceId: utterance.id, text: '', discard: true });
        return undefined;
      }
      const uttId = utterance.id ?? crypto.randomUUID();
      const durationMs = Math.round((utterance.pcm.length / BYTES_PER_SAMPLE / utterance.sampleRate) * 1_000);
      let audioPath = '';
      if (utterance.pcm.length > 0) {
        audioPath = path.join(sessionId, `${uttId}.wav`);
        writePcm16Wav(path.join(this.root, audioPath), utterance.pcm, utterance.sampleRate, this.provenanceFor(utterance.role, uttId, sessionId));
      }
      this.ctx.sqlite.db
        .prepare(
          `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, turn, created_at, generation)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uttId,
          sessionId,
          utterance.role,
          utterance.startedAt,
          durationMs,
          audioPath,
          utterance.text,
          utterance.textSource,
          utterance.unitFrom,
          utterance.unitTo,
          utterance.turn ?? null,
          Date.now(),
          // 会话切换线：该段属于哪一代 O5 连接（插件缺席 / 未切换过 = 首代 1）
          this.ctx.sessionRotation?.generationOf(sessionId) ?? 1,
        );
      this.enforceRetention();
      // 用户段无文字 → ASR 异步回填（失败静默降级 text_source=none）
      if (utterance.role === 'user' && utterance.text === '' && audioPath !== '') {
        this.backfillAsr(uttId, sessionId, path.join(this.root, audioPath), utterance.streamed === true);
      }
      return { id: uttId, audioPath };
    } catch {
      // 旁路纪律：落库失败绝不反噬音频时钟
      if (utterance.streamed === true && utterance.id !== undefined) this.notifyPartial({ sessionId, utteranceId: utterance.id, text: '', discard: true });
      return undefined;
    }
  }

  /** ASR 回填旁路（异步；asr 缺席/未启用/失败均静默，text_source 保持 none；出过临时字的段没有定稿时发撤销）。 */
  private backfillAsr(uttId: string, sessionId: string, wavAbsPath: string, streamed: boolean): void {
    const asr = this.ctx.asr;
    const discard = (): void => {
      if (streamed) this.notifyPartial({ sessionId, utteranceId: uttId, text: '', discard: true });
    };
    if (!asr || !asr.enabled) return discard();
    this.pendingAsr.set(sessionId, (this.pendingAsr.get(sessionId) ?? 0) + 1);
    void asr
      .transcribe(wavAbsPath)
      .then((text) => {
        if (text === '') return discard();
        this.ctx.sqlite.db
          .prepare(`UPDATE utterances SET text = ?, text_source = 'asr' WHERE id = ? AND text = ''`)
          .run(text, uttId);
        // 自动起标题：用户第一句（ASR 回填）优先于助手口播（旁路；bridge 缺席静默）
        try {
          this.ctx.interactionBridge?.autoTitle(sessionId, text, 'user');
        } catch {
          // 旁路纪律
        }
        if (streamed) this.settle(uttId);
        const event: UserTranscriptEvent = { sessionId, text, ts: Date.now(), utteranceId: uttId };
        for (const handler of this.userTranscriptHandlers) {
          try {
            handler(event);
          } catch {
            // 转写同步是旁路，消费者失败不影响录音与 ASR 回填。
          }
        }
      })
      .catch(() => {
        // 静默降级：text_source 保持 none（出过临时字的段撤掉临时字）
        discard();
      })
      .finally(() => this.settleAsrPending(sessionId));
  }

  /** 一段 ASR 回填结束（成功或失败）：计数 −1，归零即唤醒 drainTranscripts 的等待者。 */
  private settleAsrPending(sessionId: string): void {
    const remaining = Math.max(0, (this.pendingAsr.get(sessionId) ?? 0) - 1);
    if (remaining === 0) {
      this.pendingAsr.delete(sessionId);
      const waiters = this.drainWaiters.get(sessionId);
      this.drainWaiters.delete(sessionId);
      for (const wake of waiters ?? []) wake();
    } else {
      this.pendingAsr.set(sessionId, remaining);
    }
  }

  /**
   * 等本会话已发出、尚未定稿的 ASR 回填完成（会话切换前把最近原话收齐）。超时即返回，pending = 仍未完成的段数。
   * 只等已经收段送检的；正在说、还没收段的那一截不在计数里（切换边界本就要求用户静默）。
   */
  drainTranscripts(sessionId: string, timeoutMs?: number): Promise<{ pending: number }> {
    if ((this.pendingAsr.get(sessionId) ?? 0) === 0) return Promise.resolve({ pending: 0 });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters.get(sessionId)?.delete(wake);
        resolve({ pending: this.pendingAsr.get(sessionId) ?? 0 });
      };
      const wake = (): void => finish();
      const timer = timeoutMs === undefined ? undefined : setTimeout(finish, Math.max(0, timeoutMs));
      let waiters = this.drainWaiters.get(sessionId);
      if (waiters === undefined) {
        waiters = new Set();
        this.drainWaiters.set(sessionId, waiters);
      }
      waiters.add(wake);
    });
  }

  /**
   * 环形保留：recordings 总量超 maxTotalMb → 删最旧会话目录 + utterances 行。
   * pinned 豁免（sessions.pinned=1，v13）：保留会话的目录与行绝不清理；
   * 保留会话把总量顶破上限时，未保留候选删完即停（宁可暂时超限也不动保留数据）。
   * 最新会话（多为进行中）与原实现一致：永不删除。
   */
  private enforceRetention(): void {
    try {
      const limitBytes = this.config.maxTotalMb * MB;
      const pinned = this.pinnedSessionIds();
      const sizes = this.sessionDirSizes();
      let total = sizes.reduce((sum, item) => sum + item.bytes, 0);
      const newest = sizes[sizes.length - 1];
      // 删除候选：未保留 + 非最新（最旧在前，sessionDirSizes 已按 earliest 升序）
      const candidates = sizes.filter((item) => !pinned.has(item.sessionId) && item !== newest);
      for (const oldest of candidates) {
        if (total <= limitBytes) break;
        fs.rmSync(path.join(this.root, oldest.sessionId), { recursive: true, force: true });
        this.ctx.sqlite.db.prepare('DELETE FROM utterances WHERE session_id = ?').run(oldest.sessionId);
        total -= oldest.bytes;
      }
    } catch {
      // 旁路纪律：清理失败不反噬录音链路
    }
  }

  /** 保留会话 id 集（sessions 表 pinned=1；查询失败按空集处理——清理旁路不抛错）。 */
  private pinnedSessionIds(): Set<string> {
    try {
      const rows = this.ctx.sqlite.db.prepare('SELECT id FROM sessions WHERE pinned = 1').all() as Array<{ id: string }>;
      return new Set(rows.map((row) => row.id));
    } catch {
      return new Set();
    }
  }

  /** 各会话目录大小（按最早 utterance started_at 升序 = 最旧在前）。 */
  private sessionDirSizes(): Array<{ sessionId: string; bytes: number; earliest: number }> {
    if (!fs.existsSync(this.root)) return [];
    const entries = fs
      .readdirSync(this.root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory());
    const result: Array<{ sessionId: string; bytes: number; earliest: number }> = [];
    for (const entry of entries) {
      const dir = path.join(this.root, entry.name);
      let bytes = 0;
      for (const file of fs.readdirSync(dir)) {
        try {
          bytes += fs.statSync(path.join(dir, file)).size;
        } catch {
          // 文件竞态删除：跳过
        }
      }
      const row = this.ctx.sqlite.db
        .prepare('SELECT MIN(started_at) AS earliest FROM utterances WHERE session_id = ?')
        .get(entry.name) as { earliest: number | null };
      result.push({ sessionId: entry.name, bytes, earliest: row.earliest ?? fs.statSync(dir).mtimeMs });
    }
    return result.sort((a, b) => a.earliest - b.earliest);
  }
}

/** admin-server 录音网关（与 createConfigGateway 同一模式）。 */
export function createRecordingGateway(center: RecordingCenter): RecordingGateway {
  return {
    listUtterances: (sessionId) => center.listUtterances(sessionId),
    audioFilePath: (uttId) => center.audioFilePath(uttId),
    audioFileBytes: (uttId) => center.audioFileBytes(uttId),
  };
}

export const name = 'recording';
export const inject = {
  sqlite: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  // asr 经 ctx.provide 注册（目录序在 recording 之前，运行期必然已就位）；真可选：缺席时回填旁路静默跳过
  asr: { required: false },
  // turn-trace 目录序在 recording 之后（provide 不广播，required 会卡死）：运行期 VAD 收段时已就位；缺席时回合锚点静默跳过
  turnTrace: { required: false },
  // 自动起标题（ASR 回填的用户第一句）：目录序在前；缺席静默
  interactionBridge: { required: false },
  // 会话切换线：写录音段时取代次（目录序在后、provide 不广播；缺席 = 首代 1）
  sessionRotation: { required: false },
  // 声纹锁：VAD 收段后门控（enforce + 非主人 → 静默丢段）；缺席 / mode=off = 照常落库。
  // 6059b7b 接入、e637f8d9 合并修复时整段丢失过——recording-speaker-lock.test.ts 守着这条接线
  speakerLock: { required: false },
};

export function apply(ctx: Context, config: RecordingPluginConfig = {}): void {
  ctx.provide('recording', new RecordingCenter(ctx, config));
}
