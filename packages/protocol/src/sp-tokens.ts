/**
 * O5 special token 枚举（47 个，取自模型侧的 special token 结构定义）。
 *
 * 协议红线：sp_tokens 只存不用 —— 不得据其做任何控制行为（architecture.md §14.3）。
 */
export const SP_TOKENS = {
  // ── system ────────────────────────────────────────────────
  IM_START: '<|im_start|>',
  IM_END: '<|im_end|>',
  AUDIO_START: '<|audio_start|>',
  AUDIO_END: '<|audio_end|>',

  // ── unit ──────────────────────────────────────────────────
  UNIT_OPEN: '<unit>',
  UNIT_CLOSE: '</unit>',

  // ── user_video ────────────────────────────────────────────
  USER_VIDEO_SLOT_OPEN: '<user_video_slot>',
  USER_VIDEO_SLOT_CLOSE: '</user_video_slot>',
  IMAGE_OPEN: '<image>',
  IMAGE_PLACEHOLDER: '<|image_placeholder|>',
  IMAGE_CLOSE: '</image>',
  SLICE_OPEN: '<slice>',
  SLICE_CLOSE: '</slice>',

  // ── user_audio ────────────────────────────────────────────
  USER_AUDIO_SLOT_OPEN: '<user_audio_slot>',
  AUDIO_PLACEHOLDER: '<|audio_placeholder|>',
  USER_AUDIO_SLOT_CLOSE: '</user_audio_slot>',

  // ── input_event ───────────────────────────────────────────
  INPUT_EVENT_SLOT_OPEN: '<input_event_slot>',
  INPUT_EVENT_SLOT_CLOSE: '</input_event_slot>',
  TOOL_RESPONSE_OPEN: '<tool_response>',
  TOOL_RESPONSE_CLOSE: '</tool_response>',
  TOOL_RESPONSE_EVENT_OPEN: '<tool_response_event>',
  TOOL_RESPONSE_EVENT_CLOSE: '</tool_response_event>',
  STANDALONE_EVENT_OPEN: '<standalone_event>',
  STANDALONE_EVENT_CLOSE: '</standalone_event>',
  TOOL_CALL_ID_OPEN: '<tool_call_id>',
  TOOL_CALL_ID_CLOSE: '</tool_call_id>',
  TOOL_STARTED: '<|tool_started|>',
  EVENT_BUDGET_REACHED: '<|event_budget_reached|>',
  TOOL_RESPONSE_STREAMING: '<|tool_response_streaming|>',

  // ── ai_spoken ─────────────────────────────────────────────
  AI_SPOKEN_SLOT_OPEN: '<ai_spoken_slot>',
  AI_SPOKEN_SLOT_CLOSE: '</ai_spoken_slot>',
  LISTEN: '<|listen|>',
  SPEAK: '<|speak|>',
  SPOKEN_SLOT_EOS: '<|spoken_slot_eos|>',
  SPOKEN_TURN_EOS: '<|spoken_turn_eos|>',
  TTS_PAD: '<|tts_pad|>',

  // ── ai_non_spoken ─────────────────────────────────────────
  AI_NON_SPOKEN_SLOT_OPEN: '<ai_non_spoken_slot>',
  AI_NON_SPOKEN_SLOT_CLOSE: '</ai_non_spoken_slot>',
  NO_ACTION: '<|no_action|>',
  THINK_OPEN: '<think>',
  THINK_CLOSE: '</think>',
  TOOL_CALL_OPEN: '<tool_call>',
  TOOL_CALL_CLOSE: '</tool_call>',
  NON_SPOKEN_EOS: '<|non_spoken_eos|>',
  NON_SPOKEN_BUDGET_REACHED: '<|non_spoken_budget_reached|>',
  NON_SPOKEN_HOLD: '<|non_spoken_hold|>',
  NON_SPOKEN_ABORT: '<|non_spoken_abort|>',
} as const;

export type SpTokenName = keyof typeof SP_TOKENS;
export type SpToken = (typeof SP_TOKENS)[SpTokenName];

/** 全部 47 个 token 字面量（用于校验/只存不用的审计）。 */
export const SP_TOKEN_VALUES: readonly SpToken[] = Object.values(SP_TOKENS) as SpToken[];
