/**
 * toolflow 插件 —— 组合工具流中心（多工具编排 DAG 执行器）。
 *
 * - 注册即校验：zod 结构校验 + 节点 id 唯一 + next 引用存在 + 拓扑排序（有环报错）；
 * - 节点类型：
 *   - tool：经大脑工具面执行（ctx.brain.toolExecutor —— 与 ReAct 同一暴露方式，
 *     shell/run_agent/八中心/动态工具全走这一个面；工具异常已被折叠为回填消息）；
 *   - condition：jsonpath-lite 自实现取值 + 比较（eq/ne/gt/gte/lt/lte/exists/contains），
 *     取值上下文 { input, nodes }（nodes = 已完成节点结果）；不通过则下游跳过；
 *   - parallel：直接后继 Promise.all 并发执行；
 * - 节点级失败策略 onError：fail-fast（默认，中止整流，余下节点 skipped）| continue；
 * - 每个节点结果上 AgentBus topic 'toolflow'（summary 一句话，body_ref = 结果 JSON）。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  AdminValidationError,
  BUS_PRIORITY,
  toAdminValidationError,
  type ToolFlowRecord,
  type ToolflowGateway,
} from '@cpmo/protocol';
import { BUS_TOPIC_TOOLFLOW, TOOLFLOW_TASK_PREFIX } from '../../constants';
// 类型侧引入以激活 Context 模块增强（ctx.brain）
import type {} from '../brain';

declare module 'cordis' {
  interface Context {
    toolflow: ToolflowCenter;
  }
}

// ─── 流定义（zod 即协议） ────────────────────────────────────

export const FLOW_CONDITION_OPS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'exists', 'contains'] as const;
export type FlowConditionOp = (typeof FLOW_CONDITION_OPS)[number];

const flowNodeBase = {
  id: z.string().min(1),
  next: z.array(z.string().min(1)).default([]),
  /** 节点级失败策略：fail-fast 中止整流；continue 记失败继续走下游。 */
  onError: z.enum(['fail-fast', 'continue']).default('fail-fast'),
};

export const flowNodeSchema = z.discriminatedUnion('kind', [
  z.object({ ...flowNodeBase, kind: z.literal('tool'), tool: z.string().min(1), args: z.record(z.unknown()).default({}) }),
  z.object({
    ...flowNodeBase,
    kind: z.literal('condition'),
    /** jsonpath-lite 表达式（根 = { input, nodes }），如 $.nodes.step1.spoken。 */
    path: z.string().min(1),
    op: z.enum(FLOW_CONDITION_OPS),
    value: z.unknown().optional(),
  }),
  z.object({ ...flowNodeBase, kind: z.literal('parallel') }),
]);

export const toolFlowSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  entry: z.string().min(1),
  nodes: z.array(flowNodeSchema).min(1),
});

export type FlowNode = z.infer<typeof flowNodeSchema>;
export type FlowNodeKind = FlowNode['kind'];
export type ToolFlow = z.infer<typeof toolFlowSchema>;
export type ToolFlowInput = z.input<typeof toolFlowSchema>;

// ─── jsonpath-lite（自实现，无依赖） ─────────────────────────

/** 取值：支持 $.a.b、a.b、[0]、['key']、["key"] 组合；缺路径返回 undefined。 */
export function jsonPathGet(root: unknown, path: string): unknown {
  let rest = path.trim();
  if (rest.startsWith('$')) rest = rest.slice(1);
  if (rest.length > 0 && !rest.startsWith('.') && !rest.startsWith('[')) rest = `.${rest}`;
  const tokenRe = /^(?:\.([A-Za-z_$][\w$-]*)|\[(\d+)\]|\[(['"])((?:(?!\3).)*)\3\])/;
  const tokens: Array<string | number> = [];
  while (rest.length > 0) {
    const match = tokenRe.exec(rest);
    if (!match) throw new Error(`非法 jsonpath：${path}`);
    if (match[1] !== undefined) tokens.push(match[1]);
    else if (match[2] !== undefined) tokens.push(Number(match[2]));
    else tokens.push(match[4]!);
    rest = rest.slice(match[0].length);
  }
  let current: unknown = root;
  for (const token of tokens) {
    if (current === null || current === undefined) return undefined;
    if (typeof token === 'number') {
      current = Array.isArray(current) ? current[token] : undefined;
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[token];
    } else {
      return undefined;
    }
  }
  return current;
}

/** 比较：数值比较走 Number()（NaN 恒 false）；eq/ne/contains 走 JSON 值语义。 */
export function compareValues(op: FlowConditionOp, actual: unknown, expected: unknown): boolean {
  switch (op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'eq':
      return JSON.stringify(actual) === JSON.stringify(expected);
    case 'ne':
      return JSON.stringify(actual) !== JSON.stringify(expected);
    case 'contains':
      if (typeof actual === 'string') return actual.includes(String(expected));
      if (Array.isArray(actual)) return actual.some((item) => JSON.stringify(item) === JSON.stringify(expected));
      return false;
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      const a = Number(actual);
      const b = Number(expected);
      if (Number.isNaN(a) || Number.isNaN(b)) return false;
      return op === 'gt' ? a > b : op === 'gte' ? a >= b : op === 'lt' ? a < b : a <= b;
    }
  }
}

// ─── 拓扑排序（Kahn；有环报错） ──────────────────────────────

/** 返回拓扑序节点 id；引用缺失 / 出现环即抛错。 */
export function topoSort(nodes: FlowNode[]): string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  if (byId.size !== nodes.length) throw new Error('toolflow 节点 id 重复');
  const indegree = new Map<string, number>(nodes.map((node) => [node.id, 0]));
  for (const node of nodes) {
    for (const nextId of node.next) {
      if (!byId.has(nextId)) throw new Error(`toolflow 节点引用缺失：${node.id} → ${nextId}`);
      indegree.set(nextId, (indegree.get(nextId) ?? 0) + 1);
    }
  }
  const queue = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift()!;
    order.push(id);
    for (const nextId of byId.get(id)!.next) {
      const remaining = indegree.get(nextId)! - 1;
      indegree.set(nextId, remaining);
      if (remaining === 0) queue.push(nextId);
    }
  }
  if (order.length !== nodes.length) {
    const cyclic = nodes.map((node) => node.id).filter((id) => !order.includes(id));
    throw new Error(`toolflow 存在环：${cyclic.join(' → ')}`);
  }
  return order;
}

// ─── 执行结果模型 ────────────────────────────────────────────

export type FlowNodeStatus = 'ok' | 'failed' | 'skipped';

export interface FlowNodeResult {
  nodeId: string;
  kind: FlowNodeKind;
  status: FlowNodeStatus;
  /** tool 节点：口播结论（工具面已截断 ≤2048B）。 */
  spoken?: string;
  artifactRef?: string;
  /** condition 节点：比较结果。 */
  passed?: boolean;
  error?: string;
}

export interface FlowRunResult {
  runId: string;
  flowId: string;
  status: 'done' | 'failed';
  /** 执行顺序即记录顺序（含 skipped）。 */
  results: FlowNodeResult[];
}

export interface FlowRunOptions {
  /** 工具执行归属任务 ID（工作区/审计按此归档）；缺省 flow_<runId>。 */
  taskId?: string;
  /** 条件取值上下文的 input 段。 */
  input?: Record<string, unknown>;
}

/** 大脑工具面折叠式错误回填的识别（BrainToolExecutor 永不 throw，失败折叠为标记前缀）。 */
const FOLDED_ERROR_RE = /^\[(未知工具|参数错误|工具失败|未配置|[^\]]*缺席|工具已停用|工具未激活)\]/;

// ─── 中心实现 ────────────────────────────────────────────────

interface FlowRow {
  id: string;
  name: string;
  entry: string;
  def_json: string;
  created_at: number;
  updated_at: number;
}

/** toolflow_flows 表行 → 管理面记录（nodes 取自 def_json）。 */
function toFlowRecord(row: FlowRow): ToolFlowRecord {
  return {
    id: row.id,
    name: row.name,
    entry: row.entry,
    nodes: (JSON.parse(row.def_json) as ToolFlow).nodes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class ToolflowCenter {
  private readonly flows = new Map<string, ToolFlow>();

  constructor(private readonly ctx: Context) {}

  /** 注册即校验：zod + entry 存在 + 拓扑可排（有环报错）。 */
  register(input: ToolFlowInput): ToolFlow {
    const flow = toolFlowSchema.parse(input);
    if (!flow.nodes.some((node) => node.id === flow.entry)) {
      throw new Error(`toolflow 入口节点不存在：${flow.entry}`);
    }
    topoSort(flow.nodes);
    this.flows.set(flow.id, flow);
    return flow;
  }

  unregister(id: string): boolean {
    return this.flows.delete(id);
  }

  // ─── 流定义落库（toolflow_flows 表；tech-doc 缺口#3：不再只驻内存） ───

  /** 启动装载：流定义表全量注册进内存（坏行跳过并告警，不阻断启动）。 */
  loadPersisted(): void {
    const rows = this.ctx.sqlite.db.prepare('SELECT id, def_json FROM toolflow_flows').all() as Array<{
      id: string;
      def_json: string;
    }>;
    for (const row of rows) {
      try {
        this.register(JSON.parse(row.def_json) as ToolFlowInput);
      } catch (error) {
        this.ctx.logger?.warn?.('toolflow 流定义装载失败 %s: %s', row.id, String(error));
      }
    }
  }

  /** 注册（即校验：zod + 入口存在 + 拓扑可排）+ 落库（管理面 CRUD 写入口）。 */
  saveFlow(input: ToolFlowInput): ToolFlowRecord {
    const flow = this.register(input);
    const now = Date.now();
    this.ctx.sqlite.db
      .prepare(
        `INSERT INTO toolflow_flows (id, name, entry, def_json, created_at, updated_at)
         VALUES (@id, @name, @entry, @def, @now, @now)
         ON CONFLICT(id) DO UPDATE SET name = @name, entry = @entry, def_json = @def, updated_at = @now`,
      )
      .run({ id: flow.id, name: flow.name, entry: flow.entry, def: JSON.stringify(flow), now });
    return this.getRecord(flow.id)!;
  }

  /** 删除流（内存 + 表；任一侧删到即 true）。 */
  deleteFlow(id: string): boolean {
    const dbRemoved = this.ctx.sqlite.db.prepare('DELETE FROM toolflow_flows WHERE id = ?').run(id).changes > 0;
    const memRemoved = this.flows.delete(id);
    return dbRemoved || memRemoved;
  }

  getRecord(id: string): ToolFlowRecord | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM toolflow_flows WHERE id = ?').get(id) as
      | FlowRow
      | undefined;
    return row ? toFlowRecord(row) : undefined;
  }

  listRecords(): ToolFlowRecord[] {
    const rows = this.ctx.sqlite.db
      .prepare('SELECT * FROM toolflow_flows ORDER BY created_at DESC')
      .all() as FlowRow[];
    return rows.map(toFlowRecord);
  }

  get(id: string): ToolFlow | undefined {
    return this.flows.get(id);
  }

  list(): ToolFlow[] {
    return [...this.flows.values()];
  }

  /** DAG 执行：拓扑序推进；parallel 直接后继并发；condition 不通过/fail-fast 时下游 skipped。 */
  async run(id: string, options: FlowRunOptions = {}): Promise<FlowRunResult> {
    const flow = this.flows.get(id);
    if (!flow) throw new Error(`toolflow 不存在：${id}`);
    const runId = `flowrun_${randomUUID().slice(0, 8)}`;
    const taskId = options.taskId ?? `${TOOLFLOW_TASK_PREFIX}_${runId}`;
    const byId = new Map(flow.nodes.map((node) => [node.id, node]));
    const order = topoSort(flow.nodes);
    const reachable = this.reachableFrom(flow, flow.entry);
    /** 已激活（至少一条活跃入边）的节点。 */
    const active = new Set<string>([flow.entry]);
    /** 完成记录（插入序即执行序）。 */
    const done = new Map<string, FlowNodeResult>();
    let aborted = false;

    const execNode = async (node: FlowNode): Promise<FlowNodeResult> => {
      if (node.kind === 'tool') {
        if (!this.ctx.brain) {
          return { nodeId: node.id, kind: node.kind, status: 'failed', error: '大脑缺席：brain 插件未装配，无法执行 tool 节点' };
        }
        const result = await this.ctx.brain.toolExecutor.execute(node.tool, JSON.stringify(node.args), { taskId });
        const failed = FOLDED_ERROR_RE.test(result.spoken);
        return {
          nodeId: node.id,
          kind: node.kind,
          status: failed ? 'failed' : 'ok',
          spoken: result.spoken,
          ...(result.artifactRef !== undefined ? { artifactRef: result.artifactRef } : {}),
          ...(failed ? { error: result.spoken.slice(0, 200) } : {}),
        };
      }
      if (node.kind === 'condition') {
        try {
          const context = { input: options.input ?? {}, nodes: Object.fromEntries(done) };
          const actual = jsonPathGet(context, node.path);
          return { nodeId: node.id, kind: node.kind, status: 'ok', passed: compareValues(node.op, actual, node.value) };
        } catch (error) {
          return { nodeId: node.id, kind: node.kind, status: 'failed', error: String(error).slice(0, 200) };
        }
      }
      return { nodeId: node.id, kind: node.kind, status: 'ok' };
    };

    /** 落记录 + 上总线 + 激活下游。 */
    const finalize = (node: FlowNode, result: FlowNodeResult): void => {
      done.set(node.id, result);
      this.publishNode(flow, runId, result);
      if (result.status === 'failed' && node.onError === 'fail-fast') {
        aborted = true;
        return;
      }
      const activates =
        (result.status === 'ok' && (node.kind !== 'condition' || result.passed === true)) ||
        (result.status === 'failed' && node.onError === 'continue');
      if (activates) for (const nextId of node.next) active.add(nextId);
    };

    const skip = (node: FlowNode): void => {
      const result: FlowNodeResult = { nodeId: node.id, kind: node.kind, status: 'skipped' };
      done.set(node.id, result);
      this.publishNode(flow, runId, result);
    };

    for (const nodeId of order) {
      if (!reachable.has(nodeId) || done.has(nodeId)) continue;
      const node = byId.get(nodeId)!;
      if (aborted || !active.has(nodeId)) {
        skip(node);
        continue;
      }
      const result = await execNode(node);
      finalize(node, result);
      // parallel：直接后继 Promise.all 并发（后继的下游仍回主拓扑循环推进）
      if (node.kind === 'parallel' && result.status === 'ok' && !aborted) {
        const children = node.next.filter((childId) => !done.has(childId));
        const settled = await Promise.all(
          children.map(async (childId) => {
            const child = byId.get(childId)!;
            return [child, await execNode(child)] as const;
          }),
        );
        for (const [child, childResult] of settled) finalize(child, childResult);
      }
    }

    const status: FlowRunResult['status'] = aborted ? 'failed' : 'done';
    this.ctx.bus.publish({
      topic: BUS_TOPIC_TOOLFLOW,
      priority: status === 'failed' ? BUS_PRIORITY.HIGH : BUS_PRIORITY.NORMAL,
      summary: `工具流 ${flow.name} ${status === 'done' ? '完成' : '失败'}（${done.size} 节点）`,
      source: 'toolflow',
      body_ref: runId,
    });
    return { runId, flowId: flow.id, status, results: [...done.values()] };
  }

  /** entry 可达集（不可达节点不执行也不记 skipped）。 */
  private reachableFrom(flow: ToolFlow, entry: string): Set<string> {
    const byId = new Map(flow.nodes.map((node) => [node.id, node]));
    const seen = new Set<string>();
    const stack = [entry];
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const nextId of byId.get(id)?.next ?? []) stack.push(nextId);
    }
    return seen;
  }

  /** 节点结果上总线（topic 'toolflow'；body_ref = 结果 JSON，summary 一句话）。 */
  private publishNode(flow: ToolFlow, runId: string, result: FlowNodeResult): void {
    this.ctx.bus.publish({
      topic: BUS_TOPIC_TOOLFLOW,
      priority: result.status === 'failed' ? BUS_PRIORITY.HIGH : BUS_PRIORITY.LOW,
      summary: `[${flow.id}] 节点 ${result.nodeId} ${result.status}`,
      source: 'toolflow',
      body_ref: JSON.stringify({ runId, flowId: flow.id, ...result }),
    });
  }
}

// ─── 管理面写网关（admin-server 注入；注册期校验折叠为 AdminValidationError） ───

/** toolflow 写网关：GET/POST/PUT/DELETE /api/v1/toolflows 的实现面。 */
export function createToolflowGateway(center: ToolflowCenter): ToolflowGateway {
  const save = (input: unknown): ToolFlowRecord => {
    try {
      return center.saveFlow(input as ToolFlowInput);
    } catch (error) {
      throw toAdminValidationError(error, 'toolflow 流定义校验失败');
    }
  };
  return {
    list: () => center.listRecords(),
    get: (id) => center.getRecord(id),
    create: (input) => {
      const id = (input as { id?: unknown } | null | undefined)?.id;
      if (typeof id === 'string' && center.getRecord(id) !== undefined) {
        throw new AdminValidationError(`toolflow 已存在：${id}（更新请走 PUT /toolflows/:id）`);
      }
      return save(input);
    },
    update: (id, input) => {
      if (center.getRecord(id) === undefined) return undefined;
      const body = { ...(typeof input === 'object' && input !== null ? input : {}), id };
      return save(body);
    },
    remove: (id) => center.deleteFlow(id),
  };
}

export const name = 'toolflow';
export const inject = {
  sqlite: { required: true },
  bus: { required: true },
  brain: { required: false },
};

export function apply(ctx: Context): void {
  const center = new ToolflowCenter(ctx);
  center.loadPersisted();
  ctx.provide('toolflow', center);
}
