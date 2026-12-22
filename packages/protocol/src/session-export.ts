/**
 * 会话导出共享类型（GET /api/v1/sessions/:id/export → zip 下载）。
 *
 * manifest.json 按 AgentBundle 形状组织（Go 版服务端 internal/dto/bundle.go 的
 * json 字段名逐一对齐）：
 * - topic / sessions / messages(transcript) / voice_utterances / tool_call_logs /
 *   session_events / units / o5_snapshots / model_protocol_history(wire 全量，含 sp_tokens)；
 * - harness 侧对不上的字段一律置 null（不造假值），差异集中列在 manifest._compat；
 * - harness 特有的补充信息放各行的 _harness 扩展字段（bundle 读方可整体忽略）；
 * - 时间戳：bundle.go 为 Go time.Time（RFC3339 字符串），导出统一转 ISO 8601；
 *   原始 epoch ms 需要时在 _harness 内保留。
 *
 * zip 内容：manifest.json + recordings/<uttId>.wav（该会话全部有音频的 utterance）。
 * harness 扩展段（bundle 读方可整体忽略）：transcript（会话转写）/ tasks + task_events（后台任务与其事件流）。
 */
import type { ContentProvenance } from './content-label';

/** bundle.go BundleTopic 对齐（harness 无 topic 概念：以会话为 topic）。 */
export interface ExportTopic {
  id: number | null;
  topic_id: string;
  user_id: number | null;
  title: string;
  label: string;
  last_seq: number;
}

/** bundle.go BundleSession 对齐。 */
export interface ExportSession {
  id: number | null;
  session_id: string;
  topic_id: string;
  started_at: string;
  ended_at: string | null;
  /** harness 扩展：sessions 表原生字段。 */
  _harness: {
    status: string;
    pinned: boolean;
    copy_id: string;
    parent_id: string | null;
    started_at_ms: number;
    /** 非正常结束原因（interrupted=进程退出时未收口、下次启动补收口；正常结束为 null）。 */
    end_reason: string | null;
  };
}

/** bundle.go BundleMessage 对齐（transcript：由 utterances 的文字面生成）。 */
export interface ExportMessage {
  id: number | null;
  topic_id: string;
  session_id: string;
  seq: number;
  role: string;
  modality: string;
  content: string;
  metadata: string | null;
  created_at: string;
}

/** bundle.go BundleVoice 对齐（utterances 表行的元数据面）。 */
export interface ExportVoiceUtterance {
  id: number | null;
  voice_id: string;
  topic_id: string;
  session_id: string;
  duration_ms: number;
  status: string;
  transcript: string;
  /** 对应 messages[].seq（harness 无独立 message 表 id，见 _compat）。 */
  message_id: number | null;
  created_at: string;
  /** harness 扩展：录音段原生元数据 + zip 内音频相对路径。 */
  _harness: {
    role: string;
    started_at_ms: number;
    unit_from: number | null;
    unit_to: number | null;
    text_source: string;
    sample_rate: number;
    audio_file: string | null;
  };
}

/** bundle.go BundleToolCall 对齐（tool_call_log 表行）。 */
export interface ExportToolCall {
  id: number | null;
  topic_id: string;
  session_id: string;
  tool_call_id: string;
  agent_turn_id: string | null;
  tool_name: string;
  arguments: string;
  result: string | null;
  success: boolean;
  duration_ms: number | null;
  status: string;
  category: string | null;
  exec_location: string | null;
  created_at: string;
}

/** bundle.go BundleSessionEvent 对齐（units 表行 → 会话细粒度时间线）。 */
export interface ExportSessionEvent {
  id: number | null;
  session_id: string;
  stage: string;
  payload: string;
  created_at: string;
}

/** bundle.go BundleUnit 对齐（units 表行；harness 无 o5schema 五轨文档，tracks_json 置 null）。 */
export interface ExportUnit {
  id: number | null;
  topic_id: string;
  session_id: string;
  unit_index: number;
  agent_turn_id: string | null;
  t_start_ms: number;
  dur_ms: number;
  tracks_json: string | null;
  media_refs: string | null;
  tokenizer_id: string | null;
  sdk_version: string | null;
  extension_manifest_id: string | null;
  validation_status: string | null;
  parser_validated: boolean;
  metadata: string | null;
  created_at: string;
}

/** bundle.go BundleProtocolHistory 对齐（wire_events 全量：媒体已摘要化，含 sp_tokens 行）。 */
export interface ExportProtocolHistory {
  id: number | null;
  session_id: string;
  generation: number;
  ordinal: number;
  direction: string;
  adapter_profile: string | null;
  event_type: string;
  event_json: string;
  unit_index: number | null;
  agent_turn_id: string | null;
  committed: boolean;
  created_at: string;
  /** harness 扩展：原始事件序列化字节数（媒体聚合行为桶内累计）。 */
  _harness: { size_bytes: number };
}

/**
 * harness 扩展：会话转写（session_transcript 表，按回合聚合——一回合 / 一段思考 / 一条提示一行；
 * 与 messages 的区别：messages 来自录音分段，这里还含键入文字、思考轨与系统提示）。
 */
export interface ExportTranscriptItem {
  id: number;
  session_id: string;
  seq: number;
  /** user / assistant / think / system。 */
  role: string;
  /** typed / asr / model / think / notice。 */
  source: string;
  text: string;
  unit_index: number | null;
  turn_id: string | null;
  meta: Record<string, unknown> | null;
  /** 该段开始时刻（ISO 8601）。 */
  created_at: string;
  _harness: { ts_ms: number };
}

/** harness 扩展：后台任务（brain_tasks 表；本会话发起的全部委派任务，含请求与最终结论全文）。 */
export interface ExportTask {
  task_id: string;
  session_id: string;
  request: string;
  mode: string;
  status: string;
  rounds: number;
  result: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

/** harness 扩展：后台任务事件（brain_task_events 表：进度 / 工具调用 / 工具结果 / 模型文本 / 推理内容 / 追加指令…）。 */
export interface ExportTaskEvent {
  id: number;
  session_id: string;
  task_id: string;
  /** 任务内序号（与 delegation.message / messages(after) 的 seq 一致）。 */
  seq: number;
  iteration: number;
  role: string;
  kind: string;
  /** 库内版本（≤8KB）。 */
  content: string;
  /** 结构体（progress 进度快照 / card 卡片 / tool 调用信息等；无则 null）。 */
  payload: Record<string, unknown> | null;
  created_at: string;
  _harness: { ts_ms: number };
}

/** 与 bundle.go 的差异清单（读方据此判断兼容层怎么接）。 */
export interface ExportCompat {
  source: string;
  bundle_ref: string;
  /** 各 section 中恒为 null 的字段（harness 无对应数据，不造假值）。 */
  nulled_fields: Record<string, string[]>;
  /** 整段缺失/恒空的数据面。 */
  missing_data: string[];
  /** harness 扩展字段清单（bundle 读方可整体忽略）。 */
  extensions: string[];
  notes: string[];
}

/** manifest.json 顶层（AgentBundle 对齐 + _compat 差异清单）。 */
export interface SessionExportManifest {
  /** Mixed user/AI archive; individual AI audio/messages are labelled separately. */
  content_provenance?: ContentProvenance;
  topic: ExportTopic;
  sessions: ExportSession[];
  messages: ExportMessage[];
  voice_utterances: ExportVoiceUtterance[];
  tool_call_logs: ExportToolCall[];
  session_events: ExportSessionEvent[];
  session_events_truncated: boolean;
  units: ExportUnit[];
  o5_snapshots: never[];
  model_protocol_history: ExportProtocolHistory[];
  /** harness 扩展：会话转写（按回合聚合；bundle 读方可忽略）。 */
  transcript: ExportTranscriptItem[];
  /** harness 扩展：本会话的后台任务（task_events 的归属与结论）。 */
  tasks: ExportTask[];
  /** harness 扩展：本会话全部后台任务的事件流（按落库先后）。 */
  task_events: ExportTaskEvent[];
  _compat: ExportCompat;
}

/** zip 内音频条目（core 侧已做路径防穿越校验，admin-server 只负责读文件打包）。 */
export interface SessionExportAudioFile {
  /** zip 内相对路径（recordings/<uttId>.wav）。 */
  zipPath: string;
  /** 磁盘绝对路径（core RecordingCenter.audioFilePath 解析）。 */
  absPath: string;
  /** Label-aware bytes (including old files), assembled by core. */
  data?: Uint8Array;
}

export interface SessionExportResult {
  manifest: SessionExportManifest;
  audioFiles: SessionExportAudioFile[];
}

/** admin-server 面向导出的网关（由 @cpmo/core session-export service 实现并注入）。 */
export interface SessionExportGateway {
  /** 组装该会话的导出包（manifest + 音频文件清单）；会话不存在返回 undefined。 */
  buildExport(sessionId: string): SessionExportResult | undefined;
}
