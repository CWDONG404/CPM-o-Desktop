/**
 * 接口返回对象 model（工程要求 §13：不用 map 做返回对象）。
 * 与 core 真表同形的类型一律从 @cpmo/protocol 取，本文件只留 admin-server 独有的聚合视图。
 */

/** GET /dashboard：开发者控制台总览的计数瓦片（全部从真实数据现算，不给演示数据）。 */
export interface DashboardSummary {
  /** 在线的语音会话连接数（session bridge 实时计数）。 */
  sessionsActive: number;
  /** 进行中的后台任务数（pending / running / waiting_tool）。 */
  tasksRunning: number;
  memoryL1Count: number;
  /** L2 条数（总览只取最近 100 条：达到上限时 memoryL2AtLeast=true，界面显示「100+」）。 */
  memoryL2Count: number;
  memoryL2AtLeast: boolean;
  /** 已启用的规则条数。 */
  rulesEnabled: number;
}

/** PUT /config/:namespace 请求体（返回对象复用 @cpmo/protocol 的 Config* 类型）。 */
export interface ConfigUpdateRequest {
  values: Record<string, unknown>;
}
