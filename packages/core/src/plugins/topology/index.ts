/**
 * topology 插件 —— 实时链路拓扑数据源 TopologyGateway（消融说明 §五 1-2）。
 *
 * 聚合三处已有信息，不新增探测（旁路纪律：任何单项聚合失败折叠为该节点
 * error/idle，绝不抛错反噬业务路径）：
 * 1. precheck 能力就绪 —— admin-server 侧注入 runPrecheck 闭包（逻辑复用，
 *    core 不重写探测；未注入时跳过该数据源；结果带 TTL 缓存，见 PRECHECK_CACHE_TTL_MS）；
 * 2. 配置中心 —— 各 namespace 的插件级 enabled 开关 / 档位（interaction.mode、
 *    o5-adapter.dialect、fork.subscribers…）；
 * 3. 运行时 —— metrics gauges（event-loop lag / 委派并发）、会话活跃数（sessions 表）、
 *    perception 引擎存活、search 向量路/分词器在位、fork 订阅者名单。
 *
 * 输出统一模型 TopologyNode{moduleId,label,status,mode?,detail,since} + 静态边表；
 * 状态（status|mode）变化才通知订阅者 —— admin-server 经现有 /ws 推 'topology.update'。
 */
import { Context } from 'cordis';
import type {
  TopologyEdge,
  TopologyGateway,
  TopologyNode,
  TopologyNodeStatus,
  TopologyPrecheckItem,
  TopologyPrecheckProvider,
  TopologySnapshot,
} from '@cpmo/protocol';
import { TOPOLOGY_REFRESH_INTERVAL_MS } from '../../constants';
// 类型侧引入以激活 Context 模块增强（各中心服务均为可选依赖）
import type {} from '../brain';
import type {} from '../fork';
import type {} from '../interaction-bridge';
import type {} from '../memory';
import type {} from '../metrics';
import type {} from '../perception';
import type {} from '../search';
import type {} from '../task-session';
import type {} from '../todo';
import type {} from '../cron';
import type {} from '../notes';
import type {} from '../toolflow';
import type {} from '../tool-registry';
import type {} from '../mcp';
import type {} from '../wire-ledger';
import type {} from '../trace-log';

declare module 'cordis' {
  interface Context {
    topology: TopologyCenter;
  }
}

// ─── 节点/边词表（moduleId 与消融矩阵 §二 对齐；前端契约） ────

/** 全部节点（moduleId → label；顺序即建议展示顺序：主水路 → 委派支路 → 旁路 → 基座）。 */
const NODE_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['interaction', '会话接入'],
  ['fork', '数据分发'],
  ['o5-adapter', '语音模型（MiniCPM-o 5.5）'],
  ['perception', '唤醒与人脸检测'],
  ['rule-gate', '输入过滤与自动触发'],
  ['brain', '任务模型（后台 Agent）'],
  ['executor', '命令执行'],
  ['agent-runner', '子智能体（三方 CLI）'],
  ['task-session', '会话中心'],
  ['todo', '待办中心'],
  ['cron', '定时任务中心'],
  ['toolflow', '工具流中心'],
  ['notes', '笔记中心'],
  ['tools', '工具注册表'],
  ['mcp', 'MCP 服务'],
  ['memory', '记忆中心'],
  ['search', '搜索中心'],
  ['metrics', '监控'],
  ['wire-ledger', '通信记录'],
  ['developer', '运行日志'],
  ['sqlite', 'SQLite'],
  ['config-center', '配置中心'],
];

/** precheck key → moduleId（多 key 归并到同一节点时取最差 status）。 */
const PRECHECK_MODULE_MAP: Readonly<Record<string, string>> = {
  sqlite: 'sqlite',
  'data-dir': 'sqlite',
  'config-seed': 'config-center',
  'o5-adapter': 'o5-adapter',
  brain: 'brain',
  executor: 'agent-runner',
  embedding: 'search',
  'perception-kws': 'perception',
  'perception-face': 'perception',
};

/** 静态边表（kind：main=主水路 / delegate=委派支路 / bypass=观测与增强旁路）。 */
interface EdgeDef {
  id: string;
  from: string;
  to: string;
  kind: TopologyEdge['kind'];
  label?: string;
}

const EDGE_DEFS: readonly EdgeDef[] = [
  // 主链路（音频时钟所在）
  { id: 'bridge-fork', from: 'interaction', to: 'fork', kind: 'main', label: '音轨归一' },
  { id: 'fork-o5', from: 'fork', to: 'o5-adapter', kind: 'main', label: 'copy#1 语音模型' },
  { id: 'bridge-task-session', from: 'interaction', to: 'task-session', kind: 'main', label: '会话簿' },
  { id: 'gate-o5', from: 'rule-gate', to: 'o5-adapter', kind: 'main', label: '自动触发注入' },
  // 唤醒检测与输入过滤
  { id: 'bridge-perception', from: 'interaction', to: 'perception', kind: 'bypass', label: '媒体旁路副本' },
  { id: 'perception-gate', from: 'perception', to: 'rule-gate', kind: 'main', label: '唤醒/人脸信号' },
  { id: 'gate-brain', from: 'rule-gate', to: 'brain', kind: 'delegate', label: '自动触发后台任务' },
  // 后台任务支路
  { id: 'fork-brain', from: 'fork', to: 'brain', kind: 'delegate', label: 'copy#2 上下文观察' },
  { id: 'o5-brain', from: 'o5-adapter', to: 'brain', kind: 'delegate', label: 'delegate_task' },
  { id: 'brain-executor', from: 'brain', to: 'executor', kind: 'delegate', label: 'shell/run_agent' },
  { id: 'executor-agent-runner', from: 'executor', to: 'agent-runner', kind: 'delegate', label: '子智能体' },
  { id: 'brain-search', from: 'brain', to: 'search', kind: 'delegate', label: 'search_memory' },
  { id: 'brain-memory', from: 'brain', to: 'memory', kind: 'delegate', label: '记忆提炼' },
  { id: 'brain-todo', from: 'brain', to: 'todo', kind: 'delegate', label: 'todo 工具' },
  { id: 'brain-cron', from: 'brain', to: 'cron', kind: 'delegate', label: 'cron 工具' },
  { id: 'brain-notes', from: 'brain', to: 'notes', kind: 'delegate', label: '笔记工具' },
  { id: 'brain-toolflow', from: 'brain', to: 'toolflow', kind: 'delegate', label: 'toolflow' },
  { id: 'brain-tools', from: 'brain', to: 'tools', kind: 'delegate', label: '热注册工具面' },
  { id: 'brain-mcp', from: 'brain', to: 'mcp', kind: 'delegate', label: 'MCP 工具' },
  // 观测与增强旁路（红线⑦：旁路永不反噬）
  { id: 'memory-search', from: 'memory', to: 'search', kind: 'bypass', label: 'L2 入索引' },
  { id: 'bridge-wire', from: 'interaction', to: 'wire-ledger', kind: 'bypass', label: '通信记录' },
  { id: 'bridge-metrics', from: 'interaction', to: 'metrics', kind: 'bypass', label: '指标插桩' },
  { id: 'brain-trace', from: 'brain', to: 'developer', kind: 'bypass', label: '运行日志' },
];

/** precheck status 排序（归并同节点多项时取最差）。 */
const PRECHECK_SEVERITY: Readonly<Record<TopologyPrecheckItem['status'], number>> = { ok: 0, warn: 1, fail: 2 };

/**
 * precheck 探测结果的缓存 TTL（毫秒）。巡检每 5s 一次，但 precheck 14 项探测（SQLite COUNT / fs 检查 / 配置读取）
 * 代价不小且结果变化慢——缓存 60s 后才重算，空闲时这条探测链从 12 次/分钟降到 1 次/分钟（Windows 空闲 CPU 项之一）。
 */
const PRECHECK_CACHE_TTL_MS = 60_000;

/** TopologyCenter 构造选项（测试注入用；生产走默认值）。 */
export interface TopologyCenterOptions {
  /** precheck 缓存 TTL（默认 60s；0 = 每次都重算，即关闭缓存）。 */
  precheckTtlMs?: number;
  /** 时钟（默认 Date.now；测试注入虚拟时钟）。 */
  now?: () => number;
}

interface NodeState {
  signature: string;
  since: number;
}

export class TopologyCenter {
  private readonly listeners: Array<(snapshot: TopologySnapshot) => void> = [];
  private readonly nodeStates = new Map<string, NodeState>();
  private precheckProvider: TopologyPrecheckProvider | undefined;
  private refreshTimer: NodeJS.Timeout | null = null;
  /** setPrecheckProvider 排下的延迟刷新（dispose 时清掉，别在上下文停了之后还去碰服务）。 */
  private pendingRefresh: NodeJS.Immediate | null = null;
  /** precheck 缓存 TTL 与时钟（见 TopologyCenterOptions；测试注入虚拟时钟用）。 */
  private readonly precheckTtlMs: number;
  private readonly now: () => number;
  /** precheck 探测结果缓存（{ items, at }；换 provider 时作废，失败不缓存）。 */
  private precheckCache: { items: TopologyPrecheckItem[]; at: number } | null = null;

  constructor(private readonly ctx: Context, options: TopologyCenterOptions = {}) {
    this.precheckTtlMs = options.precheckTtlMs ?? PRECHECK_CACHE_TTL_MS;
    this.now = options.now ?? Date.now;
    // 配置开关变化即刷新（enabled/mode/subscribers 改动立刻反映到拓扑）
    const unsubscribe = ctx.configCenter.subscribe(() => this.refresh());
    // 运行时状态（lag / 会话活跃 / 委派并发 / 引擎存活）靠周期巡检兜底
    this.refreshTimer = setInterval(() => this.refresh(), TOPOLOGY_REFRESH_INTERVAL_MS);
    this.refreshTimer.unref?.();
    ctx.on('dispose', () => {
      unsubscribe();
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = null;
      if (this.pendingRefresh) clearImmediate(this.pendingRefresh);
      this.pendingRefresh = null;
    });
  }

  /** precheck 数据源注入（admin-server 侧传 runPrecheck 闭包；core 不重写探测）。
   * 注入发生在启动关键路径上（startServer 里），而 precheck 是 14 项探测——推迟到下一轮事件循环再刷新，
   * 免得把 ready 握手顶慢（巡检定时器 5s 后也会兜底刷新一次）。 */
  setPrecheckProvider(provider: TopologyPrecheckProvider): void {
    this.precheckProvider = provider;
    this.precheckCache = null; // 数据源换了：缓存立即作废
    if (this.pendingRefresh === null) {
      this.pendingRefresh = setImmediate(() => {
        this.pendingRefresh = null;
        this.refresh();
      });
    }
  }

  /** 状态变化订阅（status|mode 变化才回调）。 */
  subscribe(listener: (snapshot: TopologySnapshot) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  /** 当前全量快照（GET /api/v1/topology 数据源；同时刷新 since 账本）。 */
  snapshot(): TopologySnapshot {
    return this.compute().snapshot;
  }

  /** 巡检：算快照，有节点状态变化才广播（listener 异常吞掉——旁路纪律）。 */
  refresh(): void {
    const { snapshot, changed } = this.compute();
    if (!changed) return;
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // 订阅者异常不拖累聚合器
      }
    }
  }

  // ─── 聚合计算 ─────────────────────────────────────────────

  private compute(): { snapshot: TopologySnapshot; changed: boolean } {
    const now = Date.now();
    const precheck = this.collectPrecheck();
    const runtime = this.collectRuntime();
    let changed = false;
    const nodes: TopologyNode[] = NODE_LABELS.map(([moduleId, label]) => {
      const computed = this.computeNode(moduleId, label, precheck, runtime);
      const signature = `${computed.status}|${computed.mode ?? ''}`;
      const previous = this.nodeStates.get(moduleId);
      if (previous === undefined || previous.signature !== signature) {
        this.nodeStates.set(moduleId, { signature, since: now });
        changed = true;
      }
      return { ...computed, since: this.nodeStates.get(moduleId)?.since ?? now };
    });
    const edges: TopologyEdge[] = EDGE_DEFS.map((def) => ({
      ...def,
      ...(def.id === 'fork-o5' ? { metric: { label: '活跃会话', value: runtime.sessionsActive } } : {}),
      ...(def.id === 'o5-brain' ? { metric: { label: '后台任务并发', value: runtime.delegationsRunning } } : {}),
    }));
    return { snapshot: { generatedAt: now, nodes, edges }, changed };
  }

  private collectPrecheck(): Map<string, TopologyPrecheckItem> {
    const byModule = new Map<string, TopologyPrecheckItem>();
    if (!this.precheckProvider) return byModule;
    try {
      for (const item of this.cachedPrecheckItems()) {
        const moduleId = PRECHECK_MODULE_MAP[item.key];
        if (moduleId === undefined) continue;
        const existing = byModule.get(moduleId);
        if (existing === undefined || PRECHECK_SEVERITY[item.status] > PRECHECK_SEVERITY[existing.status]) {
          byModule.set(moduleId, item);
        }
      }
    } catch {
      // precheck 失败按无数据处理（该数据源缺席，不反噬拓扑）
    }
    return byModule;
  }

  /** precheck 探测带 TTL 缓存（巡检 5s 一次但探测代价大：见 PRECHECK_CACHE_TTL_MS）。失败不缓存——下一轮巡检重试。 */
  private cachedPrecheckItems(): TopologyPrecheckItem[] {
    const now = this.now();
    if (this.precheckCache !== null && now - this.precheckCache.at < this.precheckTtlMs) {
      return this.precheckCache.items;
    }
    try {
      const items = this.precheckProvider!();
      this.precheckCache = { items, at: now };
      return items;
    } catch {
      return [];
    }
  }

  private collectRuntime(): { sessionsActive: number; delegationsRunning: number; lagP99: number } {
    let sessionsActive = 0;
    try {
      sessionsActive = (
        this.ctx.sqlite.db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE status = 'active'").get() as {
          n: number;
        }
      ).n;
    } catch {
      // sessions 表不可用：按 0 处理
    }
    let delegationsRunning = 0;
    try {
      delegationsRunning =
        this.ctx.brain?.list().filter((task) => task.status === 'running' || task.status === 'pending').length ?? 0;
    } catch {
      // brain 缺席/异常：按 0 处理
    }
    let lagP99 = 0;
    try {
      lagP99 = this.ctx.metrics?.eventLoopLagStats().p99 ?? 0;
    } catch {
      // metrics 缺席：按 0 处理
    }
    return { sessionsActive, delegationsRunning, lagP99 };
  }

  /** namespace 的插件级 enabled 开关当前值（未落库按默认 true）。 */
  private nsEnabled(namespace: string): boolean {
    return this.ctx.configCenter.get<boolean>(namespace, 'enabled', true) !== false;
  }

  private nsString(namespace: string, key: string, fallback: string): string {
    const value = this.ctx.configCenter.get<string>(namespace, key, fallback);
    return typeof value === 'string' ? value : fallback;
  }

  /** 单节点状态判定（优先级：disabled > error(precheck fail) > degraded > active/idle）。 */
  // eslint-disable-next-line complexity
  private computeNode(
    moduleId: string,
    label: string,
    precheck: Map<string, TopologyPrecheckItem>,
    runtime: { sessionsActive: number; delegationsRunning: number; lagP99: number },
  ): Omit<TopologyNode, 'since'> {
    const item = precheck.get(moduleId);
    const base = (status: TopologyNodeStatus, detail: string, mode?: string): Omit<TopologyNode, 'since'> => ({
      moduleId,
      label,
      status,
      ...(mode !== undefined ? { mode } : {}),
      detail,
    });
    const flowStatus = (active: boolean): TopologyNodeStatus => (active ? 'active' : 'idle');

    switch (moduleId) {
      case 'interaction': {
        if (!this.nsEnabled('interaction')) return base('disabled', '会话接入已停用（interaction.enabled=false）');
        if (this.ctx.interactionBridge === undefined) return base('idle', 'interaction-bridge 插件未装载');
        return base(flowStatus(runtime.sessionsActive > 0), `活跃会话 ${runtime.sessionsActive}`);
      }
      case 'fork': {
        if (!this.nsEnabled('fork')) return base('disabled', '数据分发已停用：所有下游断供（主链路断流）');
        const disabledKeys = this.ctx.forkSettings?.disabledSubscriberKeys() ?? [];
        const subscriberCount = this.ctx.forkHub?.subscriberNames().length ?? 0;
        if (disabledKeys.length > 0) {
          return base('degraded', `订阅者被关：${disabledKeys.join('、')}（在册 ${subscriberCount}）`);
        }
        return base(flowStatus(runtime.sessionsActive > 0), `在册订阅者 ${subscriberCount}`);
      }
      case 'o5-adapter': {
        const dialect = this.nsString('o5-adapter', 'dialect', 'semantic-v5');
        if (!this.nsEnabled('o5-adapter')) return base('disabled', '语音模型已停用（o5-adapter.enabled=false）', dialect);
        if (item?.status === 'fail') return base('error', item.detail, dialect);
        if (item?.status === 'warn') return base('degraded', item.detail, dialect);
        return base(flowStatus(runtime.sessionsActive > 0), item?.detail ?? `协议 ${dialect}`, dialect);
      }
      case 'brain': {
        if (!this.nsEnabled('brain')) return base('disabled', '任务模型已停用：delegate_task 返回不可用说明');
        if (item?.status === 'fail') return base('error', item.detail);
        if (item?.status === 'warn') return base('degraded', item.detail, 'llm');
        return base(
          flowStatus(runtime.delegationsRunning > 0),
          `${item?.detail ?? 'LLM 端点见配置'} · 后台任务并发 ${runtime.delegationsRunning}`,
          item !== undefined ? 'llm' : undefined,
        );
      }
      case 'executor': {
        if (!this.nsEnabled('executor')) return base('disabled', '命令执行已停用（executor.enabled=false）');
        return base('active', '策略拦截返回说明不 throw；driver 档位见配置');
      }
      case 'agent-runner': {
        if (!this.nsEnabled('agent-runner')) return base('disabled', '子智能体已停用（agent-runner.enabled=false）');
        if (item?.status === 'fail') return base('error', item.detail);
        if (item?.status === 'warn') return base('degraded', item.detail);
        return base('active', item?.detail ?? '子智能体（CLI）档位见配置');
      }
      case 'rule-gate': {
        if (!this.nsEnabled('rule-gate')) {
          return base('disabled', '输入过滤已停用：输入全量放行（风暴风险）、唤醒检测与自动触发不执行');
        }
        return base('active', '输入过滤（G1）+ 自动触发动作（G3）在岗');
      }
      case 'perception': {
        const status = this.safePerceptionStatus();
        if (status === undefined) return base('idle', '唤醒与人脸检测插件未装载（语音交互不受影响）');
        const engines = [
          ['KWS', status.kws],
          ['人脸', status.face],
        ] as const;
        const running = engines.filter(([, engine]) => engine.running);
        const enabledEngines = engines.filter(([, engine]) => engine.enabled);
        if (enabledEngines.length === 0) return base('disabled', '两引擎均已配置关闭');
        if (running.length === engines.length) return base('active', `KWS+人脸引擎运行中 · gallery ${status.galleryCount} 人`);
        const detailParts = engines.map(
          ([name, engine]) =>
            `${name}:${engine.running ? '运行' : engine.enabled ? (engine.modelsPresent ? '未运行' : '模型缺失') : '关闭'}`,
        );
        return base('degraded', detailParts.join(' · '));
      }
      case 'task-session':
        return this.ctx.taskSession !== undefined
          ? base(flowStatus(runtime.sessionsActive > 0), `活跃会话 ${runtime.sessionsActive}`)
          : base('idle', 'task-session 插件未装载');
      case 'todo':
      case 'cron':
      case 'toolflow':
      case 'notes': {
        const present =
          moduleId === 'todo'
            ? this.ctx.todo
            : moduleId === 'cron'
              ? this.ctx.cron
              : moduleId === 'toolflow'
                ? this.ctx.toolflow
                : this.ctx.notes;
        if (!this.nsEnabled(moduleId)) return base('disabled', `${label}已停用（${moduleId}.enabled=false）`);
        return present !== undefined ? base('active', '独立 Cordis 插件，热插拔') : base('idle', `${moduleId} 插件未装载`);
      }
      case 'tools': {
        if (!this.nsEnabled('tools')) return base('disabled', '工具注册表已停用（tools.enabled=false）');
        return this.ctx.toolRegistry !== undefined
          ? base('active', '热注册工具面在岗（autoApprove 默认关）')
          : base('idle', 'tool-registry 插件未装载');
      }
      case 'mcp': {
        if (!this.nsEnabled('mcp')) return base('disabled', 'MCP 服务已停用（mcp.enabled=false）');
        if (this.ctx.mcp === undefined) return base('idle', 'mcp 插件未装载');
        const summary = this.ctx.mcp.statusSummary();
        if (summary.enabled === 0) return base('idle', '未启用任何 MCP server（工具管理页可启停）');
        const detail = `启用 ${summary.enabled} · 连接 ${summary.connected} · 工具 ${summary.toolCount}`;
        if (summary.degraded > 0) return base('degraded', `${detail} · 降级 ${summary.degraded}`);
        if (summary.connected > 0) return base('active', detail);
        return base('idle', `${detail}（惰性连接中/待预热）`);
      }
      case 'memory': {
        if (!this.nsEnabled('memory')) return base('disabled', '记忆中心已停用：L1 不注入（更失忆但能聊）');
        if (this.ctx.memory === undefined) return base('idle', 'memory 插件未装载');
        if (!this.ctx.memory.distillEnabled) return base('degraded', 'L2 提炼已关（memory.distillEnabled=false），无长期沉淀');
        return base('active', 'L1 注入 + L2 沉淀在岗');
      }
      case 'search': {
        if (!this.nsEnabled('search')) return base('disabled', '搜索已停用：search_memory 返回停用说明');
        if (this.ctx.search === undefined) return base('idle', 'search 插件未装载');
        if (item?.status === 'fail') return base('error', item.detail);
        const degradedParts: string[] = [];
        if (!this.ctx.search.vectorEnabled) degradedParts.push('FTS-only（embedding 未配）');
        if (!this.ctx.search.segmenterEnabled) degradedParts.push('jieba 不可用（透传 query）');
        if (degradedParts.length > 0) return base('degraded', degradedParts.join(' · '), 'fts-only');
        return base('active', 'FTS5 + 向量 KNN + RRF 全路在岗', 'hybrid');
      }
      case 'metrics':
        return this.ctx.metrics !== undefined
          ? base('active', `event-loop lag P99 ${Math.round(runtime.lagP99 * 100) / 100}ms`)
          : base('idle', 'metrics 插件未装载（观测旁路缺席，主链无感）');
      case 'wire-ledger': {
        if (!this.nsEnabled('wire-ledger')) return base('disabled', '通信记录已停用（不再落账，已有记录保留可查）');
        return this.ctx.wireLedger !== undefined ? base('active', '模型通信有序落账在岗') : base('idle', 'wire-ledger 插件未装载');
      }
      case 'developer': {
        const developerOn = this.ctx.configCenter.get<boolean>('developer', 'enabled', false) === true;
        const traceOn = this.ctx.configCenter.get<boolean>('developer', 'traceLog', true) === true;
        if (!developerOn || !traceOn) return base('disabled', '开发者模式/运行日志未开（默认关闭，不占磁盘）');
        return this.ctx.traceLog !== undefined ? base('active', 'JSONL 运行日志在写') : base('idle', 'trace-log 插件未装载');
      }
      case 'sqlite': {
        if (item?.status === 'fail') return base('error', item.detail);
        if (item?.status === 'warn') return base('degraded', item.detail);
        return base('active', item?.detail ?? '全系统唯一硬依赖（WAL + busy_timeout）');
      }
      case 'config-center': {
        if (item?.status === 'fail') return base('error', item.detail);
        if (item?.status === 'warn') return base('degraded', item.detail);
        return base('active', item?.detail ?? '配置面注册与热生效在岗');
      }
      default:
        return base('idle', '未知模块');
    }
  }

  private safePerceptionStatus(): ReturnType<NonNullable<Context['perception']>['status']> | undefined {
    try {
      return this.ctx.perception?.status();
    } catch {
      return undefined;
    }
  }
}

/** admin-server 拓扑网关（与 createConfigGateway 同一模式；可顺带注入 precheck 闭包）。 */
export function createTopologyGateway(center: TopologyCenter, precheck?: TopologyPrecheckProvider): TopologyGateway {
  if (precheck !== undefined) center.setPrecheckProvider(precheck);
  return {
    snapshot: () => center.snapshot(),
    subscribe: (listener) => center.subscribe(listener),
  };
}

export const name = 'topology';
/** 全部数据源均为可选依赖：缺席时对应节点报 idle/未装载，聚合器自身永不缺席。 */
export const inject = {
  sqlite: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  metrics: { required: false },
  brain: { required: false },
  search: { required: false },
  memory: { required: false },
  perception: { required: false },
  interactionBridge: { required: false },
  forkHub: { required: false },
  forkSettings: { required: false },
  taskSession: { required: false },
  todo: { required: false },
  cron: { required: false },
  notes: { required: false },
  toolflow: { required: false },
  toolRegistry: { required: false },
  mcp: { required: false },
  wireLedger: { required: false },
  traceLog: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('topology', new TopologyCenter(ctx));
}
