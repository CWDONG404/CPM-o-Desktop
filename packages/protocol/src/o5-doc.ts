/**
 * O5 训练文档（.o5.json）序列化形状 —— AgentBundle→O5 doc 转换的目标类型。
 *
 * 形状对齐 o5schema 的 document.go（Doc/DocTracks/DocMedia/Trigger 等，json 字段名
 * 逐一对齐；minicpm-o5-sdk 0.0.5 口径）。导入侧（ParseDoc）要求顶层必须有 tracks 对象，
 * 否则报 "o5.json has no tracks object"。
 *
 * 导入侧（DocToTracks）实际消费面——决定了转换的最小必要字段：
 * - tracks 五轨 key：user_video / user_audio / input_event / ai_spoken / ai_non_spoken；
 * - 媒体轨段：audio|video（DocMedia：duration_sec + file_path，file_path 相对 zip 内
 *   o5.json 所在目录解析；段时长只来自 DocMedia——无媒体对象则段时长为 0）、
 *   transcript（user_audio）/ text（ai_spoken）、alignment；
 * - ai_non_spoken 段：content.kind = tool_call（tool_call_id/name/arguments）| think（text）；
 * - input_event 段：event.kind = tool_response（tool_call_id + contents[{kind:'text',text}]）
 *   | 其他 → standalone_event；
 * - start_trigger：refs 里 type='global' 的 offset_sec 直接就是绝对秒（相对时间轴 0），
 *   无 trigger → start_sec=0；mode immediate/deferrable；
 * - system.segments（{kind,text}）与 system.tools 原样拷入工程；
 * - unit_policy.unit_sec / spoken_prelook_sec。
 * - metadata / data_id：data_id 去 "duplex:" 前缀即工程标题；metadata 导入侧不读
 *   （real_time 是编辑器侧 tracks_json 元数据，导入路不落——放 metadata 仅作证据链）。
 */

/** o5 触发器锚点（type=global 时 offset_sec 即绝对秒）。 */
export interface O5TriggerRef {
  type: 'global' | 'media' | 'text';
  offset_sec: number;
  track?: string;
  segment_index?: number;
  at?: 'start' | 'end';
}

/** o5 start/abort 触发器（refs 取 AND，导入取各 ref 解析值的最大者）。 */
export interface O5Trigger {
  refs: O5TriggerRef[];
  mode: 'immediate' | 'deferrable';
}

/** O5LazyAudio / O5LazyVideo 媒体引用（file_path 相对 zip 内 o5.json 所在目录）。 */
export interface O5DocMedia {
  __class__: 'O5LazyAudio' | 'O5LazyVideo';
  duration_sec: number;
  /** 仅音频：[样本数]，按 o5schema 口径 round(duration_sec × 16000)。 */
  shape?: number[];
  file_path: string;
}

/** 媒体轨段（user_video 用 video；user_audio 用 audio+transcript；ai_spoken 用 audio+text）。 */
export interface O5MediaSegment {
  audio?: O5DocMedia | null;
  video?: O5DocMedia | null;
  start_trigger: O5Trigger | null;
  transcript?: string;
  text?: string;
}

/** ai_non_spoken 段（content.kind: tool_call | think）。 */
export interface O5NonSpokenSegment {
  start_trigger: O5Trigger | null;
  content:
    | { kind: 'tool_call'; tool_call_id: string; name: string; arguments: Record<string, unknown> }
    | { kind: 'think'; text: string };
  abort_trigger: O5Trigger | null;
}

/** input_event 段（event.kind: tool_response | standalone_event）。 */
export interface O5EventSegment {
  start_trigger: O5Trigger | null;
  event: {
    kind: 'tool_response' | 'standalone_event';
    tool_call_id?: string;
    contents: Array<{ kind: 'text'; text: string }>;
  };
}

/** 媒体轨（user_video / user_audio / ai_spoken；total_duration_sec 可为 null）。 */
export interface O5MediaTrack {
  segments: O5MediaSegment[];
  total_duration_sec: number | null;
  allow_segment_overlap: boolean;
}

/** 事件轨（input_event；无 total_duration_sec——SDK extra_forbidden）。 */
export interface O5EventTrack {
  segments: O5EventSegment[];
  allow_segment_overlap: boolean;
}

/** 非口播轨（ai_non_spoken；同为事件轨形）。 */
export interface O5NonSpokenTrack {
  segments: O5NonSpokenSegment[];
  allow_segment_overlap: boolean;
}

/** 五轨固定 key（o5schema TrackKeys 口径）。 */
export interface O5DocTracks {
  user_video: O5MediaTrack;
  user_audio: O5MediaTrack;
  input_event: O5EventTrack;
  ai_spoken: O5MediaTrack;
  ai_non_spoken: O5NonSpokenTrack;
}

/** system 段（o5schema SystemSegment：仅 kind+text）。 */
export interface O5SystemSegment {
  kind: string;
  text: string;
}

/** O5 训练文档顶层（o5schema Doc 形）。 */
export interface O5Doc {
  /** "duplex:" 前缀 + 标题（导入侧以去前缀后的部分作工程标题）。 */
  data_id: string;
  system: { segments: O5SystemSegment[]; tools: unknown[] };
  unit_policy: {
    unit_sec: number;
    non_spoken_budgets_while_listening: unknown[];
    non_spoken_budgets_while_speaking: unknown[];
    spoken_prelook_sec: number;
  };
  tracks: O5DocTracks;
  /** 导入侧不消费（证据链：来源/会话/real_time/转换告警）。 */
  metadata: Record<string, unknown>;
}

/** zip 内媒体清单项（zipPath 相对 o5.json，即 media/<uttId>.wav）。 */
export interface O5DocMediaFile {
  zipPath: string;
  absPath: string;
  /** Label-aware bytes; never fall back to the raw file when exporting AI audio. */
  data?: Uint8Array;
}

/** buildO5Doc 结果（doc + zip 文件名 + 待打包媒体 + 转换告警）。 */
export interface O5DocBuildResult {
  doc: O5Doc;
  /** zip 内文档条目名（<sessionId>.o5.json，findO5Doc 按 .o5.json 后缀定位）。 */
  fileName: string;
  mediaFiles: O5DocMediaFile[];
  /** 转换侧告警（缺音频/无终态工具行/未覆盖 speak 段等——不阻断推送）。 */
  warnings: string[];
}
