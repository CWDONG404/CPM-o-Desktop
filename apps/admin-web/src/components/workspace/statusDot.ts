/**
 * 后台任务状态点的色值（右栏任务卡 / 对话流过程组共用一份；文字 + 图标不只靠颜色——UI 规范 §6.2）：
 * 排队灰、处理中琥珀（带外圈光）、已完成蓝（= 推理段色）、失败红、已停止灰。
 */
import type { DelegationUpdateStatus } from '@cpmo/protocol';
import { SEGMENT_COLORS, STATUS_CRITICAL_FILL, STATUS_WARNING_FILL, statusTint } from '../../theme/tokens';

export const STATUS_DOT: Record<DelegationUpdateStatus, string> = {
  queued: '#8a8a8a',
  running: STATUS_WARNING_FILL,
  // 正在停止：沿用处理中的琥珀点（仍在跑），文案另起
  cancelling: STATUS_WARNING_FILL,
  done: SEGMENT_COLORS.delegation_llm_ms ?? '#0072b2',
  failed: STATUS_CRITICAL_FILL,
  cancelled: '#8a8a8a',
};

/** 「运行中」点的外圈光（原值浅琥珀 #F4E3BF；暗色方案换同语义的深底浅色，免得深底上一圈浅色补丁）。 */
export const RUNNING_HALO = statusTint('warning', '#F4E3BF');

/** 步骤行小圆点：工具橙 / 追加指令琥珀 / 其余推理蓝。 */
export const STEP_DOT: Record<'think' | 'tool' | 'control', string> = {
  tool: SEGMENT_COLORS.delegation_tool_ms ?? '#e69f00',
  control: STATUS_WARNING_FILL,
  think: SEGMENT_COLORS.delegation_llm_ms ?? '#0072b2',
};
