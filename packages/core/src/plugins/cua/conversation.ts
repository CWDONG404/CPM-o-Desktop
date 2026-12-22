 * 指令模式模型的对话历史：每一轮规划 = 用户消息（截图 / 屏幕 / 指令）+ 模型的 act 调用 + 执行结果，按顺序追加。
import type { CuaPlanMessage, CuaUserContent } from './planner';
  /** 本轮内模型与工具的往来消息（assistant tool_calls / tool 结果 / 最终文字），按顺序重放。 */
  messages?: CuaPlanMessage[];
  /** 模型直接回的文字（没调工具时）。 */
  /** 执行结果摘要（日志 / 兜底）。 */
