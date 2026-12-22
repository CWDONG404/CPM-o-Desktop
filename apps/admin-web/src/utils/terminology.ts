/**
 * 界面术语对照表（黑话净化 · 单一事实源）：
 * 架构隐喻（小脑/大脑/规则闸/反射弧/交互桥/Fork/Wire 台账…）只从用户可见文案退场，
 * 代码标识符、moduleId、namespace、文档不改。全站用户可见文案引用本表，不各自另造词。
 *
 * 每项含：display（界面直白名）+ internal（内部工程名/moduleId，Tooltip 对照用）。
 */

export interface Term {
  /** 界面展示名（直白 AI 概念）。 */
  display: string;
  /** 内部工程名（moduleId / namespace / 架构词），Tooltip 对照用。 */
  internal: string;
}

export const TERMS = {
  /** 小脑 / 前台 MiniCPM-o 5.5 / o5-adapter */
  voiceModel: { display: '语音模型（MiniCPM-o 5.5）', internal: 'o5-adapter' },
  /** 大脑 / brain / 后台模型 */
  taskModel: { display: '任务模型（后台 Agent）', internal: 'brain' },
  /** 规则闸 G1 */
  inputFilter: { display: '输入过滤', internal: 'rule-gate · G1' },
  /** G2 感知 / perception */
  perception: { display: '唤醒与人脸检测', internal: 'perception · G2' },
  /** G3 反射弧 */
  autoTrigger: { display: '自动触发动作', internal: 'rule-gate · G3' },
  /** Fork 一拆多 */
  fanout: { display: '数据分发', internal: 'fork' },
  /** 交互桥 / session bridge */
  sessionBridge: { display: '会话接入', internal: 'interaction-bridge' },
  /** executor */
  executor: { display: '命令执行', internal: 'executor' },
  /** agent-runner / 子 Agent CLI */
  subAgent: { display: '子智能体（三方 CLI）', internal: 'agent-runner' },
  /** wire-ledger / Wire 追踪 */
  wireLedger: { display: '通信记录', internal: 'wire-ledger' },
  /** trace-log / Trace 流水账 */
  traceLog: { display: '运行日志', internal: 'trace-log' },
  /** 委派 → 优先「后台任务」措辞 */
  delegation: { display: '后台任务', internal: 'delegation' },
} as const satisfies Record<string, Term>;

export type TermKey = keyof typeof TERMS;

/** Tooltip 对照文案：「语音模型（MiniCPM-o 5.5）· o5-adapter」。 */
export function termWithInternal(key: TermKey): string {
  const term = TERMS[key];
  return `${term.display} · ${term.internal}`;
}
