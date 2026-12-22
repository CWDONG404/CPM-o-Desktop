/**
 * AgentBundle → O5 训练文档转换（会话推送目标的数据面；也可单独用来导训练文档）。
 *
 * 目标格式：o5schema 的 Doc 形（document.go 的 TS 对照；导入侧消费面见
 * @cpmo/protocol o5-doc.ts 头注释）。映射是 Go 版 BuildAutoTracks（bundle→五轨）
 * 的 TS 复刻，落在 harness 真表语义上：
 *
 * - user_audio   ← utterances(role=user)：音频引用 media/<uttId>.wav + transcript；
 * - ai_spoken    ← utterances(role=assistant)：音频引用 + text（units speak 连续段
 *                  作覆盖校验——speak 段无对应 utterance 只告警，不造假文本段）；
 * - ai_non_spoken← tool_call_log → kind=tool_call（created_at=检出时刻，见下；模型放弃的调用
 *                  status='aborted' → abort_trigger=放弃时刻 created_at+duration_ms，且不落回填段——
 *                  被放弃的调用协议上不要求 tool_result；参数流解析失败 status='invalid' 不是有效调用，不落段；
 *                  后台任务自己的工具调用 close_kind='background' 不是 MiniCPM-o 5.5 发起的，不进 MiniCPM-o 5.5 轨）+
 *                  units lane=think 连续段 → kind=think（text 空——harness 不落
 *                  大脑思考原文到 units，不造假）；
 * - input_event  ← tool_call_log 里**真送达 O5** 的回填 → kind=tool_response（回填落点 =
 *                  created_at + duration_ms）。送达看 close_kind（前台管道台账的闭合方式）：result / ignore /
 *                  cancel_notice 算送达；session_gone（会话结束收口 / 会话关闭后才补记的结论）、aborted、
 *                  undelivered（语音模型连接不在）不算，不落回填段；老库行（无 close_kind）沿用旧口径
 *                  （已有结论或终态即算）；
 * - user_video   ← wire 台账视频佐证（media.summary source=video.frame 秒桶 +
 *                  input.append 携 video_frames 的行）合并为捕获区间；harness 不存
 *                  原始视频——段带真实区间时长但 zip 无对应文件（导入侧告警保留）；
 * - system       ← wire session.init 的 system.segments（仅 text 段）/system.tools；
 * - 时间轴：t0 = 会话最早记录时刻，各段 start_trigger 用 type=global 的绝对秒
 *   （导入侧直接作 start_sec）；real_time 导入路不落（编辑器侧元数据），会话起始
 *   RFC3339 记在 doc.metadata 作证据链。
 *
 * 已知口径差（不造假，注记于 metadata._harness.notes）：
 * - 老库里的后台任务工具调用（close_kind 落库之前，与前台调用分不开）仍按工具调用处理：brain 执行完
 *   一次性插行（created_at≈结束），统一按 created_at=开始、+duration_ms=回填处理，偏移 ≤ 工具耗时；
 * - 无音频文件的段仍带 DocMedia（真实时长 + media/ 路径），zip 缺该文件时
 *   导入侧以无素材段保留（时长不丢）。
 *
 * 另含最小 STORE zip 写入器（与 packages/admin-server/src/zip.ts 同源实现——
 * 依赖方向 core ↛ admin-server，不能复用；WAV 本就不可压，STORE 最稳最小）。
 */
import { contentLabellingEnabled, contentProvenance } from '@cpmo/protocol';
import { readLabelledRecording } from './content-label';
import type DatabaseType from 'better-sqlite3';
import type {
  O5Doc,
  O5DocBuildResult,
  O5DocMedia,
  O5DocMediaFile,
  O5EventSegment,
  O5MediaSegment,
  O5NonSpokenSegment,
  O5SystemSegment,
  O5Trigger,
} from '@cpmo/protocol';

/** o5schema 口径：O5LazyAudio.shape = round(duration_sec × 16000)。 */
const O5_SHAPE_SAMPLE_RATE = 16_000;
/** o5schema 默认 unit 政策。 */
const O5_UNIT_SEC = 1;
const O5_SPOKEN_PRELOOK_SEC = 0.3;
/** data_id 前缀（导入侧去此前缀作工程标题）。 */
const O5_DATA_ID_PREFIX = 'duplex:';
/** unit 节拍 1s：lane 连续段分组时相邻 tick 允许的最大间隔。 */
const LANE_RUN_MAX_GAP_MS = 1_500;
/** 视频佐证秒桶合并为捕获区间的最大间隔。 */
const VIDEO_SPAN_MAX_GAP_MS = 2_000;

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

interface SessionRow {
  id: string;
  status: string;
  created_at: number;
  updated_at: number;
}

interface UtteranceRow {
  id: string;
  role: string;
  started_at: number;
  duration_ms: number;
  audio_path: string;
  text: string;
}

interface ToolLogRow {
  tool_call_id: string;
  name: string;
  args_raw: string;
  result: string | null;
  status: string;
  duration_ms: number | null;
  created_at: number;
  /** 对 O5 的送达方式（前台管道台账闭合方式 / undelivered / background；老库行为 NULL）。 */
  close_kind: string | null;
}

interface UnitRow {
  lane: string | null;
  created_at: number;
}

interface WireRow {
  event_type: string;
  event_json: string;
  created_at: number;
}

/** lane 连续段 / 视频捕获区间（epoch ms）。 */
interface TimeSpan {
  first: number;
  last: number;
}

/** 导出组装选项（audioFilePath 缺省时不打包音频——段仍带真实时长）。 */
export interface O5DocBuildOptions {
  /** utterance 音频绝对路径解析（RecordingCenter.audioFilePath：防穿越 + 存在性校验）。 */
  audioFilePath?: (uttId: string) => string | undefined;
  /**
   * 本次要不要写隐式来源标识（doc.metadata.content_provenance、助手 WAV 的 aigl 块），
   * 缺省取发行口径（@cpmo/protocol release-profile.ts）。显式传值只为测试能同时覆盖两种发行版，不是用户开关。
   * 关掉的只是标识——媒体文件照样进 mediaFiles（字节原样），推送链路的 fail-closed 行为不变。
   */
  contentLabelling?: boolean;
}

/** 相邻时间点分组为连续段（升序输入；间隔 > maxGapMs 断开）。 */
function groupSpans(points: TimeSpan[], maxGapMs: number): TimeSpan[] {
  const spans: TimeSpan[] = [];
  for (const point of [...points].sort((a, b) => a.first - b.first)) {
    const current = spans[spans.length - 1];
    if (current !== undefined && point.first - current.last <= maxGapMs) {
      current.last = Math.max(current.last, point.last);
    } else {
      spans.push({ ...point });
    }
  }
  return spans;
}

/** args_raw → arguments（非 JSON 对象保底 {_raw}，对齐 assemble.go parseArguments）。 */
function parseArguments(raw: string): Record<string, unknown> {
  if (raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fallthrough
  }
  return { _raw: raw };
}

/** 算「送达 O5」的闭合方式：回填（结论 / 【忽略】/ 取消告知）确实推给了语音模型。 */
const DELIVERED_CLOSE_KINDS: ReadonlySet<string> = new Set(['result', 'ignore', 'cancel_notice']);

/**
 * 这条调用的回填有没有真的送达 O5：看前台管道台账的闭合方式（close_kind）——result / ignore / cancel_notice 算，
 * session_gone（会话结束收口、会话关闭后才补记的结论）/ aborted / undelivered 不算。
 * 老库行（close_kind 落库之前）无从得知，沿用旧口径：已有结论或终态即算。
 */
function deliveredToO5(row: ToolLogRow): boolean {
  if (row.close_kind !== null) return DELIVERED_CLOSE_KINDS.has(row.close_kind);
  return row.result !== null || ['done', 'success', 'failed', 'error'].includes(row.status);
}

export function buildO5Doc(
  db: DatabaseType.Database,
  sessionId: string,
  options: O5DocBuildOptions = {},
): O5DocBuildResult | undefined {
  const labelled = options.contentLabelling ?? contentLabellingEnabled();
  const session = db
    .prepare('SELECT id, status, created_at, updated_at FROM sessions WHERE id = ?')
    .get(sessionId) as SessionRow | undefined;
  if (!session) return undefined;

  const utterances = db
    .prepare(
      `SELECT id, role, started_at, duration_ms, audio_path, text
       FROM utterances WHERE session_id = ? ORDER BY started_at ASC, id ASC`,
    )
    .all(sessionId) as UtteranceRow[];
  const toolRows = db
    .prepare(
      `SELECT tool_call_id, name, args_raw, result, status, duration_ms, created_at, close_kind
       FROM tool_call_log WHERE session_id = ? AND (close_kind IS NULL OR close_kind <> 'background') ORDER BY id ASC`,
    )
    .all(sessionId) as ToolLogRow[];
  const unitRows = db
    .prepare('SELECT lane, created_at FROM units WHERE session_id = ? ORDER BY id ASC')
    .all(sessionId) as UnitRow[];
  // wire 只取转换需要的行：init（system 面）+ 视频佐证（media.summary 桶 / 携帧 input.append）
  const initRow = db
    .prepare(
      `SELECT event_type, event_json, created_at FROM wire_events
       WHERE session_id = ? AND event_type = 'session.init' AND direction = 'up'
       ORDER BY id ASC LIMIT 1`,
    )
    .get(sessionId) as WireRow | undefined;
  // 会话切换后同一会话有多条 init（每代连接一条，后续代次的 init 任务段带历史记忆 / 最近原文）：O5 doc 的 system 只有一份，
  // 这里仍取首代；多了就如实告警（多代会话按代拆样本才是训练侧的正确形状，由导出侧决策）
  const initCount = (
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM wire_events
         WHERE session_id = ? AND event_type = 'session.init' AND direction = 'up'`,
      )
      .get(sessionId) as { n: number }
  ).n;
  const videoEvidenceRows = db
    .prepare(
      `SELECT event_type, event_json, created_at FROM wire_events
       WHERE session_id = ?
         AND (event_type = 'media.summary' OR (event_type = 'input.append' AND event_json LIKE '%video_frames%'))
       ORDER BY id ASC`,
    )
    .all(sessionId) as WireRow[];

  const warnings: string[] = [];
  const mediaFiles: O5DocMediaFile[] = [];
  if (initCount > 1) {
    warnings.push(
      `会话经历 ${initCount - 1} 次切换（${initCount} 条 session.init）：system 取首代 init，后续代次 init 里的记忆段（历史记忆 / 最近原文 / 后台任务）未入 doc——多代会话建议按代拆成多个样本`,
    );
  }

  // ── 时间轴零点：会话内最早记录时刻（对齐 assemble.go sessionStartTime） ──
  let t0 = session.created_at;
  for (const row of utterances) t0 = Math.min(t0, row.started_at);
  for (const row of toolRows) t0 = Math.min(t0, row.created_at);
  for (const row of unitRows) t0 = Math.min(t0, row.created_at);
  const offsetSec = (ts: number): number => round3(Math.max(0, ts - t0) / 1000);
  const trigger = (ts: number): O5Trigger => ({
    refs: [{ type: 'global', offset_sec: offsetSec(ts) }],
    mode: 'immediate',
  });

  // ── user_audio / ai_spoken ← utterances（音频引用 media/<uttId>.wav） ──
  const lazyAudio = (durationSec: number, zipPath: string): O5DocMedia => ({
    __class__: 'O5LazyAudio',
    duration_sec: round3(durationSec),
    shape: [Math.round(durationSec * O5_SHAPE_SAMPLE_RATE)],
    file_path: zipPath,
  });
  const userAudioSegments: O5MediaSegment[] = [];
  const aiSpokenSegments: O5MediaSegment[] = [];
  for (const utt of utterances) {
    const durationSec = Math.max(0, utt.duration_ms) / 1000;
    const zipPath = `media/${utt.id}.wav`;
    const absPath = utt.audio_path !== '' ? options.audioFilePath?.(utt.id) : undefined;
    let audio: O5DocMedia | null = null;
    if (absPath !== undefined) {
      mediaFiles.push({ zipPath, absPath, data: readLabelledRecording(absPath, utt.role, utt.id, sessionId, labelled) });
      audio = lazyAudio(durationSec, zipPath);
    } else if (durationSec > 0) {
      // 音频文件不可得但时长真实：仍带 DocMedia（时长不丢），zip 缺文件由导入侧告警保留
      audio = lazyAudio(durationSec, zipPath);
      warnings.push(`utterance ${utt.id} 音频文件不可得：段保留真实时长，zip 不含 ${zipPath}`);
    }
    const segment: O5MediaSegment = { audio, start_trigger: trigger(utt.started_at) };
    if (utt.role === 'assistant') {
      segment.text = utt.text;
      aiSpokenSegments.push(segment);
    } else {
      segment.transcript = utt.text;
      userAudioSegments.push(segment);
    }
  }

  // speak 连续段覆盖校验：无对应 assistant utterance 的 speak 段只告警（不造假文本/音频段）
  const speakRuns = groupSpans(
    unitRows.filter((row) => row.lane === 'speak').map((row) => ({ first: row.created_at, last: row.created_at })),
    LANE_RUN_MAX_GAP_MS,
  );
  const assistantSpans = utterances
    .filter((row) => row.role === 'assistant')
    .map((row) => ({ first: row.started_at, last: row.started_at + Math.max(0, row.duration_ms) }));
  for (const run of speakRuns) {
    const covered = assistantSpans.some((span) => span.first <= run.last + O5_UNIT_SEC * 1000 && span.last >= run.first);
    if (!covered) {
      warnings.push(
        `speak 连续段 ${offsetSec(run.first)}s–${offsetSec(run.last)}s 无对应 assistant utterance（录音缺失？），ai_spoken 不落造假段`,
      );
    }
  }

  // ── ai_non_spoken：tool_call + think 连续段 ──
  const aiNonSpokenSegments: O5NonSpokenSegment[] = [];
  const inputEventSegments: O5EventSegment[] = [];
  for (const row of toolRows) {
    if (row.status === 'invalid') continue; // 参数流解析失败：不是有效调用（无工具名/参数），不造段
    const aborted = row.status === 'aborted' || row.close_kind === 'aborted';
    aiNonSpokenSegments.push({
      start_trigger: trigger(row.created_at),
      content: {
        kind: 'tool_call',
        tool_call_id: row.tool_call_id,
        name: row.name,
        arguments: parseArguments(row.args_raw),
      },
      abort_trigger: aborted ? trigger(row.created_at + Math.max(0, row.duration_ms ?? 0)) : null,
    });
    if (aborted) continue; // 被放弃的调用不要求回填（duplex-tool-calling §4.4），也确实没回填
    if (deliveredToO5(row)) {
      inputEventSegments.push({
        start_trigger: trigger(row.created_at + Math.max(0, row.duration_ms ?? 0)),
        event: {
          kind: 'tool_response',
          tool_call_id: row.tool_call_id,
          contents: [{ kind: 'text', text: (row.result ?? '').trim() }],
        },
      });
    } else if (row.close_kind !== null) {
      warnings.push(`工具调用 ${row.tool_call_id}（${row.name}）的回填没有送达 MiniCPM-o 5.5（${row.close_kind}），input_event 不落回填段`);
    } else {
      warnings.push(`工具调用 ${row.tool_call_id}（${row.name}）无终态回填（status=${row.status}），input_event 不落回填段`);
    }
  }
  const thinkRuns = groupSpans(
    unitRows.filter((row) => row.lane === 'think').map((row) => ({ first: row.created_at, last: row.created_at })),
    LANE_RUN_MAX_GAP_MS,
  );
  for (const run of thinkRuns) {
    // text 留空：harness 不落大脑思考原文到 units（不造假）；时段真实
    aiNonSpokenSegments.push({ start_trigger: trigger(run.first), content: { kind: 'think', text: '' }, abort_trigger: null });
  }

  // ── user_video ← wire 视频佐证（无帧则轨空） ──
  const videoBuckets: TimeSpan[] = [];
  for (const row of videoEvidenceRows) {
    try {
      const parsed = JSON.parse(row.event_json) as Record<string, unknown>;
      if (row.event_type === 'media.summary') {
        if (parsed['__mediaSummary'] !== true || parsed['source'] !== 'video.frame') continue;
        const first = typeof parsed['firstTs'] === 'number' ? parsed['firstTs'] : row.created_at;
        const last = typeof parsed['lastTs'] === 'number' ? parsed['lastTs'] : row.created_at;
        videoBuckets.push({ first, last });
      } else {
        const input = parsed['input'] as Record<string, unknown> | undefined;
        const frames = input?.['video_frames'];
        if (Array.isArray(frames) && frames.length > 0) videoBuckets.push({ first: row.created_at, last: row.created_at });
      }
    } catch {
      // 脏行跳过（台账行形状异常不阻断导出）
    }
  }
  const videoSpans = groupSpans(videoBuckets, VIDEO_SPAN_MAX_GAP_MS);
  const userVideoSegments: O5MediaSegment[] = videoSpans.map((span, index) => ({
    video: {
      __class__: 'O5LazyVideo',
      // 秒桶粒度：单桶区间至少记 1s（桶内 ≥1 帧）
      duration_sec: round3(Math.max(1, (span.last - span.first) / 1000)),
      file_path: `media/user_video/span-${index + 1}.mp4`,
    },
    start_trigger: trigger(span.first),
  }));
  if (videoSpans.length > 0) {
    warnings.push(
      `user_video ${videoSpans.length} 段为 wire 帧摘要佐证的捕获区间（harness 只存帧摘要不存原始视频，zip 无对应文件——导入侧以无素材段保留时长）`,
    );
  }

  // ── system ← wire session.init（仅 text 段；audio 引用段 o5schema SystemSegment 承载不了） ──
  const systemSegments: O5SystemSegment[] = [];
  let systemTools: unknown[] = [];
  if (initRow !== undefined) {
    try {
      const parsed = JSON.parse(initRow.event_json) as {
        system?: { segments?: Array<{ kind?: string; text?: string }>; tools?: unknown[] };
      };
      let skippedNonText = 0;
      for (const segment of parsed.system?.segments ?? []) {
        if (segment.kind === 'text' && typeof segment.text === 'string') {
          systemSegments.push({ kind: 'text', text: segment.text });
        } else {
          skippedNonText += 1;
        }
      }
      if (skippedNonText > 0) {
        warnings.push(`system 有 ${skippedNonText} 个非 text 段（ref audio 等）未入 MiniCPM-o 5.5 doc（SystemSegment 仅 kind+text）`);
      }
      if (Array.isArray(parsed.system?.tools)) systemTools = parsed.system.tools;
    } catch {
      warnings.push('session.init 台账行解析失败，system 面留空');
    }
  }

  // 段内按 start 排序（导入侧也会重排——此处保证输出确定性）
  const startOf = (segment: { start_trigger: O5Trigger | null }): number =>
    segment.start_trigger?.refs[0]?.offset_sec ?? 0;
  const byStart = <T extends { start_trigger: O5Trigger | null }>(segments: T[]): T[] =>
    [...segments].sort((a, b) => startOf(a) - startOf(b));

  const doc: O5Doc = {
    data_id: `${O5_DATA_ID_PREFIX}cpm-harness-${sessionId}`,
    system: { segments: systemSegments, tools: systemTools },
    unit_policy: {
      unit_sec: O5_UNIT_SEC,
      non_spoken_budgets_while_listening: [],
      non_spoken_budgets_while_speaking: [],
      spoken_prelook_sec: O5_SPOKEN_PRELOOK_SEC,
    },
    tracks: {
      user_video: { segments: byStart(userVideoSegments), total_duration_sec: null, allow_segment_overlap: false },
      user_audio: { segments: byStart(userAudioSegments), total_duration_sec: null, allow_segment_overlap: false },
      input_event: { segments: byStart(inputEventSegments), allow_segment_overlap: false },
      ai_spoken: { segments: byStart(aiSpokenSegments), total_duration_sec: null, allow_segment_overlap: false },
      ai_non_spoken: { segments: byStart(aiNonSpokenSegments), allow_segment_overlap: false },
    },
    metadata: {
      // 不写标识的发行版整字段省略（metadata 是开放 Record，导入侧不读它），不留空壳
      ...(labelled ? { content_provenance: contentProvenance(sessionId, 'mixed', sessionId) } : {}),
      source: 'cpm-harness',
      session_id: sessionId,
      session_status: session.status,
      exported_at: new Date().toISOString(),
      // 会话起始 RFC3339：导入路不落 real_time（编辑器侧元数据），此处仅作证据链
      real_time: { enabled: true, start: new Date(t0).toISOString() },
      _harness: {
        notes: [
          '各段 start_trigger 为 type=global 绝对秒（相对会话最早记录时刻 t0）',
          'tool_response 只给真送达 MiniCPM-o 5.5 的回填（close_kind=result/ignore/cancel_notice）；会话结束收口、会话关闭后才补记的结论、语音模型连接不在时的回填不落段；后台任务自己的工具调用（close_kind=background）不进 MiniCPM-o 5.5 轨',
          '老库行（无 close_kind）沿用旧口径；其中后台任务的工具调用与前台分不开，按 created_at=开始处理（偏移 ≤ 工具耗时）',
          'think 段 text 为空：harness units 不落大脑思考原文（不造假）',
          'user_video 段为帧摘要佐证的捕获区间，无原始视频文件',
          'tool_call_id 带 .g<n> 后缀的是会话切换后第 n 代连接上的调用（首代原样；wire 原文不带后缀，按代次去掉后缀即可对回）',
        ],
        conversion_warnings: warnings,
      },
    },
  };

  return { doc, fileName: `${sessionId}.o5.json`, mediaFiles, warnings };
}

// ─────────────────────────────────────────────────────────────
// 最小 STORE zip（与 packages/admin-server/src/zip.ts 同源实现；
// 依赖方向 core ↛ admin-server 不能复用——见文件头注释）
// ─────────────────────────────────────────────────────────────

export interface StoredZipEntry {
  /** zip 内相对路径（正斜杠分隔，如 media/<uttId>.wav）。 */
  name: string;
  data: Buffer;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const ZIP_VERSION = 20;
const FLAG_UTF8 = 0x0800;
const METHOD_STORE = 0;

const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

/** 组一个 STORE zip（条目按传入顺序写入）。 */
export function buildStoredZip(entries: StoredZipEntry[], now: Date = new Date()): Buffer {
  const { time, date } = dosDateTime(now);
  const chunks: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(ZIP_VERSION, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(METHOD_STORE, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(ZIP_VERSION, 4);
    central.writeUInt16LE(ZIP_VERSION, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(METHOD_STORE, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + entry.data.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, ...centrals, eocd]);
}

/** 解包 STORE zip（只认本写入器形状；CRC 不符/形状异常直接抛错——测试断言用）。 */
export function readStoredZipEntries(zip: Buffer): StoredZipEntry[] {
  const entries: StoredZipEntry[] = [];
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === SIG_LOCAL) {
    const method = zip.readUInt16LE(offset + 8);
    if (method !== METHOD_STORE) throw new Error(`unexpected compression method: ${method}`);
    const crc = zip.readUInt32LE(offset + 14);
    const size = zip.readUInt32LE(offset + 22);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = Buffer.from(zip.subarray(dataStart, dataStart + size));
    if (crc32(data) !== crc) throw new Error(`crc mismatch for entry: ${name}`);
    entries.push({ name, data });
    offset = dataStart + size;
  }
  return entries;
}
