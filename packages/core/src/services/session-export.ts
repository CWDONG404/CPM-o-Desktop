/**
 * 会话导出组装（GET /api/v1/sessions/:id/export 数据面：纯本地 zip 下载，不经网络）。
 *
 * 从真表组装 manifest（形状对齐 AgentBundle，即 Go 版服务端 internal/dto/bundle.go 的
 * 那套 json 字段名，见 @cpmo/protocol session-export.ts 头注释）：
 * - sessions 表 → topic + sessions（harness 无 topic 层：会话即 topic）；
 * - utterances 表 → messages（transcript 文字面）+ voice_utterances（元数据面，
 *   1:1 对应，message_id=messages[].seq）+ zip 音频清单（recordings/<uttId>.wav，
 *   绝对路径经 RecordingCenter.audioFilePath 防穿越校验）；
 * - tool_call_log 表 → tool_call_logs；
 * - units 表 → units（BundleUnit 形）+ session_events（细粒度时间线）；
 * - wire_events 表 → model_protocol_history **全量**（媒体已摘要化，含 sp_tokens 行
 *   ——红线 §14.3「只存」正是为了这里能导出）；
 * - harness 扩展段（session-export-persist.ts）：session_transcript → transcript、brain_tasks → tasks、
 *   brain_task_events → task_events（任务过程全持久化，回放与离线分析用）。
 *
 * 对不上的字段一律 null（不造假值），差异集中列在 manifest._compat。
 */
import type DatabaseType from 'better-sqlite3';
import { Context } from 'cordis';
import {
  contentLabellingEnabled,
  contentProvenance,
  INPUT_SAMPLE_RATE,
  OUTPUT_SAMPLE_RATE,
  type ExportCompat,
  type ExportMessage,
  type ExportProtocolHistory,
  type ExportSessionEvent,
  type ExportToolCall,
  type ExportUnit,
  type ExportVoiceUtterance,
  type SessionExportAudioFile,
  type SessionExportGateway,
  type SessionExportManifest,
  type SessionExportResult,
} from '@cpmo/protocol';
// 类型侧引入以激活 Context 模块增强（ctx.recording 可选：缺席时只导 manifest 无音频）
import type {} from '../plugins/recording';
import { readLabelledRecording } from './content-label';
import { buildPersistExportSections, PERSIST_EXPORT_COMPAT } from './session-export-persist';

/** O5 双工 unit 节拍（1s/格）——units[].dur_ms 的口径，见 _compat.notes。 */
const UNIT_TICK_MS = 1_000;

interface SessionRow {
  id: string;
  copy_id: string;
  parent_id: string | null;
  status: string;
  created_at: number;
  updated_at: number;
  pinned: number;
  end_reason?: string | null;
}

interface UnitRow {
  id: number;
  input_id: string | null;
  unit_index: number | null;
  direction: string;
  payload: string;
  lane: string | null;
  interrupted: number | null;
  created_at: number;
}

interface ToolLogRow {
  id: number;
  tool_call_id: string;
  name: string;
  args_raw: string;
  result: string | null;
  status: string;
  duration_ms: number | null;
  created_at: number;
}

interface UtteranceRow {
  id: string;
  role: string;
  started_at: number;
  duration_ms: number;
  audio_path: string;
  text: string;
  text_source: string;
  unit_from: number | null;
  unit_to: number | null;
  created_at: number;
}

interface WireRow {
  id: number;
  generation: number;
  ordinal: number;
  direction: string;
  event_type: string;
  event_json: string;
  unit_index: number | null;
  committed: number | null;
  size_bytes: number;
  created_at: number;
}

const iso = (ms: number): string => new Date(ms).toISOString();

/** 导出组装选项（audioFilePath 缺省时不导音频文件——manifest 仍完整）。 */
export interface SessionExportBuildOptions {
  /** utterance 音频绝对路径解析（RecordingCenter.audioFilePath：防穿越 + 存在性校验）。 */
  audioFilePath?: (uttId: string) => string | undefined;
  /**
   * 本次要不要写隐式来源标识（manifest 顶层 content_provenance、AI 消息 metadata、助手 WAV 的 aigl 块），
   * 缺省取发行口径（@cpmo/protocol release-profile.ts）。显式传值只为测试能同时覆盖两种发行版，不是用户开关。
   * 关掉的只是标识——音频文件照样进 audioFiles（字节原样），导出的 fail-closed 行为不变。
   */
  contentLabelling?: boolean;
}

export function buildSessionExport(
  db: DatabaseType.Database,
  sessionId: string,
  options: SessionExportBuildOptions = {},
): SessionExportResult | undefined {
  const labelled = options.contentLabelling ?? contentLabellingEnabled();
  const session = db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
  if (!session) return undefined;

  const units = db
    .prepare(
      `SELECT id, input_id, unit_index, direction, payload, lane, interrupted, created_at
       FROM units WHERE session_id = ? ORDER BY id ASC`,
    )
    .all(sessionId) as UnitRow[];
  const toolRows = db
    .prepare(
      `SELECT id, tool_call_id, name, args_raw, result, status, duration_ms, created_at
       FROM tool_call_log WHERE session_id = ? ORDER BY id ASC`,
    )
    .all(sessionId) as ToolLogRow[];
  const utterances = db
    .prepare(
      `SELECT id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, created_at
       FROM utterances WHERE session_id = ? ORDER BY started_at ASC, id ASC`,
    )
    .all(sessionId) as UtteranceRow[];
  // wire 全量（不走 listEvents 的 limit）：导出即审计面，含 sp_tokens/media.summary 行
  const wireRows = db
    .prepare(
      `SELECT id, generation, ordinal, direction, event_type, event_json, unit_index, committed, size_bytes, created_at
       FROM wire_events WHERE session_id = ? ORDER BY generation ASC, ordinal ASC`,
    )
    .all(sessionId) as WireRow[];

  // ── messages(transcript) + voice_utterances：utterances 1:1，message_id=seq ──
  const audioFiles: SessionExportAudioFile[] = [];
  const messages: ExportMessage[] = [];
  const voiceUtterances: ExportVoiceUtterance[] = [];
  utterances.forEach((row, index) => {
    const seq = index + 1;
    messages.push({
      id: null,
      topic_id: sessionId,
      session_id: sessionId,
      seq,
      role: row.role,
      modality: row.duration_ms > 0 ? 'voice' : 'text',
      content: row.text,
      metadata:
        labelled && row.role === 'assistant'
          ? JSON.stringify({ content_provenance: contentProvenance(row.id, 'ai_generated', sessionId) })
          : null,
      created_at: iso(row.started_at),
    });
    let audioFile: string | null = null;
    if (row.audio_path !== '' && options.audioFilePath !== undefined) {
      const absPath = options.audioFilePath(row.id);
      if (absPath !== undefined) {
        audioFile = `recordings/${row.id}.wav`;
        audioFiles.push({ zipPath: audioFile, absPath, data: readLabelledRecording(absPath, row.role, row.id, sessionId, labelled) });
      }
    }
    voiceUtterances.push({
      id: null,
      voice_id: row.id,
      topic_id: sessionId,
      session_id: sessionId,
      duration_ms: row.duration_ms,
      status: 'done',
      transcript: row.text,
      message_id: seq,
      created_at: iso(row.created_at),
      _harness: {
        role: row.role,
        started_at_ms: row.started_at,
        unit_from: row.unit_from,
        unit_to: row.unit_to,
        text_source: row.text_source,
        sample_rate: row.role === 'assistant' ? OUTPUT_SAMPLE_RATE : INPUT_SAMPLE_RATE,
        audio_file: audioFile,
      },
    });
  });

  // ── tool_call_logs ──
  const toolCallLogs: ExportToolCall[] = toolRows.map((row) => ({
    id: row.id,
    topic_id: sessionId,
    session_id: sessionId,
    tool_call_id: row.tool_call_id,
    agent_turn_id: null,
    tool_name: row.name,
    arguments: row.args_raw,
    result: row.result,
    success: row.status === 'done' || row.status === 'success',
    duration_ms: row.duration_ms,
    status: row.status,
    category: null,
    exec_location: null,
    created_at: iso(row.created_at),
  }));

  // ── units（BundleUnit 形）+ session_events（细粒度时间线，stage=lane） ──
  const exportUnits: ExportUnit[] = units.map((row) => ({
    id: row.id,
    topic_id: sessionId,
    session_id: sessionId,
    unit_index: row.unit_index ?? 0,
    agent_turn_id: null,
    t_start_ms: Math.max(0, row.created_at - session.created_at),
    dur_ms: UNIT_TICK_MS,
    tracks_json: null,
    media_refs: null,
    tokenizer_id: null,
    sdk_version: null,
    extension_manifest_id: null,
    validation_status: null,
    parser_validated: false,
    metadata: JSON.stringify({
      input_id: row.input_id,
      direction: row.direction,
      lane: row.lane,
      interrupted: row.interrupted === 1,
      payload: row.payload,
    }),
    created_at: iso(row.created_at),
  }));
  const sessionEvents: ExportSessionEvent[] = units.map((row) => ({
    id: row.id,
    session_id: sessionId,
    stage: row.lane ?? 'listen',
    payload: JSON.stringify({ unit_index: row.unit_index ?? 0, interrupted: row.interrupted === 1 }),
    created_at: iso(row.created_at),
  }));

  // ── model_protocol_history：wire 全量（含 sp_tokens；媒体已摘要化） ──
  const protocolHistory: ExportProtocolHistory[] = wireRows.map((row) => ({
    id: row.id,
    session_id: sessionId,
    generation: row.generation,
    ordinal: row.ordinal,
    direction: row.direction,
    adapter_profile: null,
    event_type: row.event_type,
    event_json: row.event_json,
    unit_index: row.unit_index,
    agent_turn_id: null,
    committed: row.committed === 1,
    created_at: iso(row.created_at),
    _harness: { size_bytes: row.size_bytes },
  }));

  const compat: ExportCompat = {
    source: 'cpm-harness',
    bundle_ref: 'AgentBundle（internal/dto/bundle.go）',
    nulled_fields: {
      topic: ['id', 'user_id'],
      sessions: ['id'],
      messages: ['id', 'metadata'],
      voice_utterances: ['id'],
      tool_call_logs: ['agent_turn_id', 'category', 'exec_location'],
      units: ['agent_turn_id', 'tracks_json', 'media_refs', 'tokenizer_id', 'sdk_version', 'extension_manifest_id', 'validation_status'],
      model_protocol_history: ['adapter_profile', 'agent_turn_id'],
    },
    missing_data: [
      'topic：harness 无 topic 层，以会话为 topic（topic_id=session_id，title 为占位）',
      'o5_snapshots：harness 无 exact 后端会话快照，恒为空数组',
      'units[].tracks_json：harness units 表是 1s unit 节拍观测行而非 o5schema 五轨文档，置 null（lane/interrupted/payload 在 metadata 与 session_events）',
    ],
    extensions: [
      'sessions[]._harness（status/pinned/copy_id/parent_id/started_at_ms/end_reason）',
      'voice_utterances[]._harness（role/started_at_ms/unit_from/unit_to/text_source/sample_rate/audio_file→zip 内 recordings/<uttId>.wav）',
      'model_protocol_history[]._harness.size_bytes（原始事件序列化字节数）',
      ...PERSIST_EXPORT_COMPAT.extensions,
    ],
    notes: [
      '时间戳统一 ISO 8601（对齐 bundle.go time.Time 的 JSON 形状）；原始 epoch ms 在各 _harness',
      'messages 由 utterances 文字面生成（transcript）；voice_utterances[].message_id 指向 messages[].seq（harness 无 message 表自增 id）',
      'units[].dur_ms 恒 1000：MiniCPM-o 5.5 双工 1s unit 节拍',
      'model_protocol_history 为 wire_events 全量（含 sp_tokens 行——红线 §14.3 只存不用）；媒体字段已摘要化为 __media/__mediaSummary 占位，event_json 绝不含原始音视频 base64',
      ...PERSIST_EXPORT_COMPAT.notes,
    ],
  };

  const manifest: SessionExportManifest = {
    // 不写标识的发行版整字段省略（SessionExportManifest.content_provenance 本就是可选字段），不留空壳
    ...(labelled ? { content_provenance: contentProvenance(sessionId, 'mixed', sessionId) } : {}),
    topic: {
      id: null,
      topic_id: sessionId,
      user_id: null,
      title: `CPM-o Desktop 会话 ${sessionId}`,
      label: '',
      last_seq: messages.length,
    },
    sessions: [
      {
        id: null,
        session_id: sessionId,
        topic_id: sessionId,
        started_at: iso(session.created_at),
        ended_at: session.status !== 'active' ? iso(session.updated_at) : null,
        _harness: {
          status: session.status,
          pinned: session.pinned === 1,
          copy_id: session.copy_id,
          parent_id: session.parent_id,
          started_at_ms: session.created_at,
          end_reason: session.end_reason ?? null,
        },
      },
    ],
    messages,
    voice_utterances: voiceUtterances,
    tool_call_logs: toolCallLogs,
    session_events: sessionEvents,
    session_events_truncated: false,
    units: exportUnits,
    o5_snapshots: [],
    model_protocol_history: protocolHistory,
    ...buildPersistExportSections(db, sessionId),
    _compat: compat,
  };

  return { manifest, audioFiles };
}

/** admin-server 导出网关（与 createRecordingGateway 同一模式；recording 缺席时无音频清单）。 */
export function createSessionExportGateway(ctx: Context): SessionExportGateway {
  return {
    buildExport: (sessionId) =>
      buildSessionExport(ctx.sqlite.db, sessionId, {
        ...(ctx.recording !== undefined
          ? { audioFilePath: (uttId: string) => ctx.recording.audioFilePath(uttId) }
          : {}),
      }),
  };
}
