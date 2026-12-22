/**
 * 链路拓扑共享类型（docs/模块消融与降级说明.md §五）。
 *
 * TopologyGateway 是「实时链路拓扑图」的数据源：core 侧聚合三处已有信息
 * （precheck 能力就绪 + 配置中心开关/档位 + metrics 运行时 gauges），
 * 不新增探测；admin-server 经 GET /api/v1/topology 暴露快照，
 * 状态变化经现有 /ws 推 'topology.update'（变化才推）。
 */

/**
 * 节点状态语义（消融矩阵的五色）：
 * - active   正常在岗且有活干（青）
 * - idle     正常在岗但当前无流量（如无活跃会话）
 * - degraded 能力收缩仍可用（黄，如 search FTS-only）
 * - disabled 被配置开关关闭（灰，能力方法返回「已停用」降级结果，服务不注销）
 * - error    能力探测失败（红，如端点未配置/二进制缺失/库不可写）
 */
export type TopologyNodeStatus = 'active' | 'degraded' | 'disabled' | 'error' | 'idle';

export interface TopologyNode {
  /** 模块 id（与消融矩阵 §二 对齐；边的 from/to 引用它）。 */
  moduleId: string;
  label: string;
  status: TopologyNodeStatus;
  /** 当前档位（如小脑方言、brain 'llm'）。 */
  mode?: string;
  /** 一句话现状说明（降级原因/流量摘要，直接可展示）。 */
  detail: string;
  /** 当前 status|mode 组合的起始时刻（状态变化即刷新）。 */
  since: number;
}

/** 边类型：main=主水路（音频时钟所在）；delegate=委派支路；bypass=观测与增强旁路。 */
export type TopologyEdgeKind = 'main' | 'delegate' | 'bypass';

export interface TopologyEdge {
  id: string;
  /** moduleId。 */
  from: string;
  /** moduleId。 */
  to: string;
  kind: TopologyEdgeKind;
  label?: string;
  /** 实时流量微标（unit/s、委派并发数等；无流量可缺省）。 */
  metric?: { label: string; value: number };
}

export interface TopologySnapshot {
  generatedAt: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
}

/**
 * precheck 项的最小形状（与 admin-server routes-health HealthPrecheckItem
 * 结构一致——precheck 逻辑复用，不在 core 里重写探测）。
 */
export interface TopologyPrecheckItem {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
}

/** precheck 提供方（admin-server 侧注入 runPrecheck 闭包）。 */
export type TopologyPrecheckProvider = () => TopologyPrecheckItem[];

/** admin-server 面向拓扑聚合器的网关（由 @cpmo/core topology 插件实现并注入）。 */
export interface TopologyGateway {
  /** 当前全量快照（GET /api/v1/topology）。 */
  snapshot(): TopologySnapshot;
  /** 状态变化订阅（节点 status/mode 变化才回调；WS 'topology.update' 推送源）。 */
  subscribe(listener: (snapshot: TopologySnapshot) => void): () => void;
}
