/**
 * rule-gate 插件 —— 规则闸（architecture.md §4，三级）。
 *
 * G1 入口硬闸：纯算术（./g1）——优先级门槛、过期丢弃、队列满丢。
 * G2 感知规则：真实 params 匹配（2026-08-31 实装）——
 *   - keyword：PerceptionEvent(kind='wake') 的命中词 对 trigger.params.keyword(s)；
 *   - face：PerceptionEvent(kind='face') 的 personId 对 trigger.params.personId(s)（'*' 通配）；
 *   - schedule：cron 触发的 BusMessage 对 scheduleRuleBinding(trigger.params)（jobId / jobIds 定向，'*' 或空参数 = 全部；
 *     带了别的参数却没 jobId 的旧版规则 = 未绑定，不匹配，每条规则每进程记一次 trace）；
 *   - event：任意 BusMessage 的 topic 对 trigger.params.topic；
 *   cooldown_ms 在真实命中时生效；每级命中/丢弃均打 trace（实战教训）。
 *   参数键口径与旧键兼容（10-16 前管理面表单写的 person / event / tool / prompt / expr）见 ./params。
 * G3 反射弧：命中规则的 action 真执行（越过两个模型）——
 *   - tool：经大脑工具面（brain.toolExecutor）执行，超时保护；
 *   - speak：发 input.standalone 形态的 BusMessage 到小脑通道 topic；
 *   - delegate：brain.delegate 发起委派（payload.request，兼容旧版规则页写的 payload.prompt）；schedule 命中、
 *     且要委派的话与该定时任务自己的提示词相同时不重复发起——定时任务到点已经由任务模型在执行；
 *   执行结果 + 命中都落 metrics 与 trace-log；触发事实同时经 AgentBus 广播
 *   给大小脑上下文（防裂脑）。
 */
import { Context } from 'cordis';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AdminValidationError,
  BUS_PRIORITY,
  METRIC_KIND,
  ruleSchema,
  ruleWriteSchema,
  scheduleRuleBinding,
  toAdminValidationError,
  type BusMessage,
  type PerceptionEvent,
  type Rule,
  type RuleGateway,
} from '@cpmo/protocol';
import {
  BUS_TOPIC_CEREBELLUM_STANDALONE,
  BUS_TOPIC_CRON,
  G1_DEFAULT_HIGH_PRIORITY_THRESHOLD,
  G1_DEFAULT_MAX_HIGH_QUEUE,
  G1_DEFAULT_MAX_QUEUE,
  G1_DEFAULT_MIN_PRIORITY,
  G1_DEFAULT_TTL_MS,
  METRIC_KIND_REFLEX_ACTION,
  PERCEPTION_EVENT_PRIORITY,
  REFLEX_ACTION_TIMEOUT_MS,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { G1Gate } from './g1';
import { eventRuleTopic, faceRuleMatches, isLegacyExprSchedule, normalizeActionPayload, paramCandidates } from './params';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.traceLog / ctx.cron）
import type {} from '../trace-log';
import type {} from '../brain';
import type {} from '../cron';

export * from './g1';
export * from './params';

declare module 'cordis' {
  interface Context {
    ruleGate: RuleGate;
  }
}

export interface RuleHit {
  rule: Rule;
  matchedAt: number;
  /** 触发现场（命中的词/人/topic，命中日志与 trace 用）。 */
  matched: string;
  /** schedule 规则命中时触发它的定时任务（= cron 消息的 body_ref）；delegate 去重用。 */
  cronJobId?: string;
}

/** G3 反射弧单次执行结果（fireReflex 返回，测试与命中日志用）。 */
export interface ReflexOutcome {
  ruleId: string;
  action: Rule['action']['kind'];
  status: 'ok' | 'failed' | 'timeout';
  detail: string;
  durationMs: number;
}

interface RuleRow {
  id: string;
  source: string;
  trigger_json: string;
  action_json: string;
  priority: number;
  cooldown_ms: number;
  enabled: number;
}

const RULE_ROW_COLUMNS = 'id, source, trigger_json, action_json, priority, cooldown_ms, enabled';

/** rules 表行 → Rule（zod 校验兜底，坏行直接抛出暴露问题）。 */
function rowToRule(row: RuleRow): Rule {
  return ruleSchema.parse({
    id: row.id,
    source: row.source,
    trigger: JSON.parse(row.trigger_json) as unknown,
    action: JSON.parse(row.action_json) as unknown,
    priority: row.priority,
    cooldown_ms: row.cooldown_ms,
    enabled: row.enabled === 1,
  });
}

// ─── G3 action payload schema（不合法 payload 折叠为 failed，不抛出） ───

const toolPayloadSchema = z.object({
  name: z.string().min(1),
  args: z.record(z.unknown()).default({}),
});
const speakPayloadSchema = z.object({ text: z.string().min(1) });
/** delegate 载荷：旧版规则页写的 prompt 键先由 ./params normalizeActionPayload 补成 request（两个都有时以 request 为准）。 */
const delegatePayloadSchema = z
  .object({
    request: z.string().optional(),
    mode: z.string().optional(),
  })
  .refine((payload): payload is { request: string; mode?: string } => payload.request !== undefined && payload.request !== '', {
    message: 'delegate 动作缺 request（要委派的话）',
    path: ['request'],
  });

/** 提示词比较口径（delegate 去重）：首尾空白去掉、连续空白压成一个。 */
function normalizePrompt(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** G1 入口硬闸阈值 + G3 反射弧配置面（改完热生效）。 */
export const ruleGateConfigSpec = defineConfigSpec({
  namespace: 'rule-gate',
  label: '输入过滤与自动触发',
  description: '输入过滤（内部名 rule-gate · G1）阈值（优先级门槛 / 过期 / 队列容量）与自动触发动作（G3）执行参数。',
  schema: z.object({
    // 显式声明 enabled 以携带危险项警示（基类对已声明的不再自动补）
    enabled: z.boolean(),
    g1MinPriority: z.number().int(),
    g1TtlMs: z.number().int().min(1),
    g1MaxQueue: z.number().int().min(1),
    g1MaxHighQueue: z.number().int().min(1),
    g1HighPriorityThreshold: z.number().int(),
    g3ActionTimeoutMs: z.number().int().min(1),
  }),
  defaults: {
    enabled: true,
    g1MinPriority: G1_DEFAULT_MIN_PRIORITY,
    g1TtlMs: G1_DEFAULT_TTL_MS,
    g1MaxQueue: G1_DEFAULT_MAX_QUEUE,
    g1MaxHighQueue: G1_DEFAULT_MAX_HIGH_QUEUE,
    g1HighPriorityThreshold: G1_DEFAULT_HIGH_PRIORITY_THRESHOLD,
    g3ActionTimeoutMs: REFLEX_ACTION_TIMEOUT_MS,
  },
  uiHints: {
    enabled: {
      label: '启用（危险）',
      help: '⚠️ 关闭后输入过滤（G1）入口全量放行（信号风暴风险）、唤醒/人脸（G2）与自动触发动作（G3）规则不匹配不执行。不建议关；仅消融演练用，二次确认后再关。',
      tier: 'common',
    },
    g1MinPriority: { label: '输入过滤 · 优先级门槛', help: '低于该优先级直接丢弃。', tier: 'common' },
    g1TtlMs: { label: '输入过滤 · 过期时间（ms）', help: '超龄事件丢弃。', tier: 'common' },
    g1MaxQueue: { label: '输入过滤 · 普通队列容量', help: '满则丢弃新事件。', tier: 'advanced' },
    g1MaxHighQueue: { label: '输入过滤 · 高优队列容量', help: '高优独立队列，不受普通队列挤占。', tier: 'advanced' },
    g1HighPriorityThreshold: { label: '高优判定阈值', help: '优先级 >= 此值走高优队列。', tier: 'advanced' },
    g3ActionTimeoutMs: {
      label: '自动触发 · 动作超时（ms）',
      help: '自动触发动作（tool/delegate）的执行超时保护。',
      tier: 'advanced',
    },
  },
});

export class RuleGate extends ConfigurablePlugin<typeof ruleGateConfigSpec.schema> {
  g1: G1Gate;
  private rules: Rule[] = [];
  private lastFiredAt = new Map<string, number>();
  /** 已记过「没绑定定时任务」trace 的 schedule 规则（每条规则每进程只记一次，免得每次到点刷一条）。 */
  private readonly unboundNoted = new Set<string>();

  constructor(ctx: Context) {
    super(ctx, ruleGateConfigSpec);
    this.g1 = this.buildG1();
    this.reload();
  }

  private buildG1(): G1Gate {
    const config = this.config;
    return new G1Gate({
      minPriority: config.g1MinPriority,
      ttlMs: config.g1TtlMs,
      maxQueue: config.g1MaxQueue,
      maxHighQueue: config.g1MaxHighQueue,
      highPriorityThreshold: config.g1HighPriorityThreshold,
    });
  }

  /** 阈值热生效：重建闸门（在途队列清空，G1 本就允许丢帧）。 */
  protected override onConfigChanged(): void {
    this.g1 = this.buildG1();
  }

  /** 规则热更新：从 rules 表全量重载。 */
  reload(): void {
    const rows = this.ctx.sqlite.db
      .prepare(`SELECT ${RULE_ROW_COLUMNS} FROM rules WHERE enabled = 1`)
      .all() as RuleRow[];
    this.rules = rows.map(rowToRule);
  }

  upsertRule(rule: Rule): void {
    this.ctx.sqlite.db
      .prepare(
        `INSERT INTO rules (id, source, trigger_json, action_json, priority, cooldown_ms, enabled)
         VALUES (@id, @source, @trigger, @action, @priority, @cooldown, @enabled)
         ON CONFLICT(id) DO UPDATE SET source=@source, trigger_json=@trigger, action_json=@action,
           priority=@priority, cooldown_ms=@cooldown, enabled=@enabled`,
      )
      .run({
        id: rule.id,
        source: rule.source,
        trigger: JSON.stringify(rule.trigger),
        action: JSON.stringify(rule.action),
        priority: rule.priority,
        cooldown: rule.cooldown_ms,
        enabled: rule.enabled ? 1 : 0,
      });
    this.reload();
  }

  /**
   * 待启用候选规则（enabled=0；大脑 proposeRules 产物默认落在这里——安全闸：
   * 须人在规则闸页逐条启用）。供 admin 规则闸页展示。
   */
  listPending(source?: Rule['source']): Rule[] {
    const rows = (
      source !== undefined
        ? this.ctx.sqlite.db
            .prepare(`SELECT ${RULE_ROW_COLUMNS} FROM rules WHERE enabled = 0 AND source = ?`)
            .all(source)
        : this.ctx.sqlite.db.prepare(`SELECT ${RULE_ROW_COLUMNS} FROM rules WHERE enabled = 0`).all()
    ) as RuleRow[];
    return rows.map(rowToRule);
  }

  /** 全部规则（含 enabled=0 候选；管理面规则列表数据源）。 */
  listAll(): Rule[] {
    const rows = this.ctx.sqlite.db.prepare(`SELECT ${RULE_ROW_COLUMNS} FROM rules ORDER BY id`).all() as RuleRow[];
    return rows.map(rowToRule);
  }

  /** 单条规则（不存在回 undefined）。 */
  getRule(id: string): Rule | undefined {
    const row = this.ctx.sqlite.db.prepare(`SELECT ${RULE_ROW_COLUMNS} FROM rules WHERE id = ?`).get(id) as
      | RuleRow
      | undefined;
    return row ? rowToRule(row) : undefined;
  }

  /** 删除规则（删后热重载出匹配集）。 */
  removeRule(id: string): boolean {
    const removed = this.ctx.sqlite.db.prepare('DELETE FROM rules WHERE id = ?').run(id).changes > 0;
    if (removed) this.reload();
    return removed;
  }

  /** 人在规则闸页启用一条候选规则（启用后热重载进入匹配集）。 */
  enable(id: string): boolean {
    const result = this.ctx.sqlite.db.prepare('UPDATE rules SET enabled = 1 WHERE id = ?').run(id);
    if (result.changes === 0) return false;
    this.reload();
    return true;
  }

  /**
   * G1 入口：判定 + 监控插桩（drop 记 g1_drop，含 verdict）+ trace（每级丢弃可回放）。
   * 外部调用方走本方法而不是直接摸 this.g1，保证丢弃可观测。
   */
  admit(item: Parameters<G1Gate['admit']>[0], now: number = Date.now()): ReturnType<G1Gate['admit']> {
    if (!this.enabled) return 'pass'; // 插件级开关：停用 = 全量放行（危险项，uiHint 已警示）
    const verdict = this.g1.admit(item, now);
    if (verdict !== 'pass') {
      this.ctx.metrics?.record({ kind: METRIC_KIND.G1_DROP, refId: item.id, payload: { verdict } });
      this.ctx.traceLog?.append('rule-gate.g1.drop', `G1 丢弃 ${item.id}（${verdict}）`, item);
    }
    return verdict;
  }

  // ─── G2 感知规则匹配（真实 params 匹配 + cooldown） ─────────

  /** cooldown 检查 + 落账（只有真实命中才占用冷却窗口）。 */
  private passCooldown(rule: Rule, now: number): boolean {
    const last = this.lastFiredAt.get(rule.id) ?? 0;
    if (now - last < rule.cooldown_ms) {
      this.ctx.traceLog?.append('rule-gate.g2.cooldown', `规则 ${rule.id} 冷却期内，拦下`, {
        ruleId: rule.id,
        sinceLastMs: now - last,
        cooldownMs: rule.cooldown_ms,
      });
      return false;
    }
    this.lastFiredAt.set(rule.id, now);
    return true;
  }

  /**
   * G2：感知事件（唤醒词/人脸）对 keyword/face 规则做真实匹配。
   * - keyword：params.keyword / params.keywords 与命中词全等（无候选 = 任意唤醒词）；
   * - face：params.personId / params.personIds 与 personId 全等（'*' 或无候选 = 任意已注册人）；
   *   旧键 params.person（姓名或 id）按 personName / personId 全等兼容。
   */
  matchPerception(event: PerceptionEvent, now: number = Date.now()): RuleHit[] {
    if (!this.enabled) return []; // 插件级开关：停用时规则不匹配不执行（G3 随之静默）
    const hits: RuleHit[] = [];
    for (const rule of this.rules) {
      let matched: string | undefined;
      if (rule.trigger.kind === 'keyword' && event.kind === 'wake' && event.keyword !== undefined) {
        const candidates = paramCandidates(rule.trigger.params, 'keyword', 'keywords');
        if (candidates.length === 0 || candidates.includes(event.keyword)) matched = event.keyword;
      } else if (rule.trigger.kind === 'face' && event.kind === 'face' && event.personId !== undefined) {
        if (faceRuleMatches(rule.trigger.params, event.personId, event.personName)) {
          matched = event.personName ?? event.personId;
        }
      }
      if (matched === undefined) continue;
      if (!this.passCooldown(rule, now)) continue;
      this.ctx.traceLog?.append('rule-gate.g2.hit', `G2 命中规则 ${rule.id}（${matched}）`, { rule: rule.id, event });
      hits.push({ rule, matchedAt: now, matched });
    }
    if (hits.length === 0) {
      this.ctx.traceLog?.append('rule-gate.g2.miss', `G2 无规则命中（${event.kind}）`, event);
    }
    return hits;
  }

  /**
   * G2：总线消息对 schedule/event 规则做匹配（cron 触发与任意 event topic）。
   * - schedule：仅 topic=cron 的消息；按 scheduleRuleBinding(params)：all = 任一定时任务，jobs = body_ref 在 jobIds 里，
   *   unbound（带了别的参数却没 jobId，旧版规则页写的 {expr} 之类）= 不匹配（每条规则每进程记一次 trace）；
   * - event：params.topic（旧键 params.event 兼容）与消息 topic 全等（必填，否则规则无效不匹配）。
   * 来源为 rule-gate 自身的消息一律跳过（防反射弧产物再触发回环）。
   */
  matchBusMessage(message: BusMessage, now: number = Date.now()): RuleHit[] {
    if (!this.enabled) return []; // 插件级开关：停用时规则不匹配不执行
    if (message.source === 'rule-gate') return [];
    const hits: RuleHit[] = [];
    for (const rule of this.rules) {
      let matched: string | undefined;
      let cronJobId: string | undefined;
      if (rule.trigger.kind === 'schedule' && message.topic === BUS_TOPIC_CRON) {
        const binding = scheduleRuleBinding(rule.trigger.params);
        if (binding.kind === 'unbound') {
          this.noteUnboundSchedule(rule);
        } else if (binding.kind === 'all' || (message.body_ref !== undefined && binding.jobIds.includes(message.body_ref))) {
          matched = `cron:${message.body_ref ?? '(unknown)'}`;
          cronJobId = message.body_ref;
        }
      } else if (rule.trigger.kind === 'event') {
        const topic = eventRuleTopic(rule.trigger.params);
        if (topic !== undefined && topic === message.topic) matched = `event:${message.topic}`;
      }
      if (matched === undefined) continue;
      if (!this.passCooldown(rule, now)) continue;
      this.ctx.traceLog?.append('rule-gate.g2.hit', `G2 命中规则 ${rule.id}（${matched}）`, {
        rule: rule.id,
        topic: message.topic,
      });
      hits.push({ rule, matchedAt: now, matched, ...(cronJobId !== undefined ? { cronJobId } : {}) });
    }
    return hits;
  }

  /** schedule 规则没绑定定时任务：每条规则每进程只记一次 trace（规则页据 scheduleRuleBinding 另有提示）。 */
  private noteUnboundSchedule(rule: Rule): void {
    if (this.unboundNoted.has(rule.id)) return;
    this.unboundNoted.add(rule.id);
    this.ctx.traceLog?.append('rule-gate.g2.unbound', `schedule 规则 ${rule.id} 没绑定定时任务（params 缺 jobId），不会触发`, {
      ruleId: rule.id,
      params: rule.trigger.params,
      // 旧版规则页只写了 cron 表达式（params.expr）的：管理面提示重新选择定时任务
      ...(isLegacyExprSchedule(rule.trigger) ? { legacyExprSchedule: true } : {}),
    });
  }

  /**
   * 感知事件全链路入口（perception 插件调用）：G1 硬闸 → G2 匹配 → G3 逐条执行。
   * 返回各命中规则的执行结果；G1 拦下返回空数组。
   */
  async handlePerception(event: PerceptionEvent, priority: number = PERCEPTION_EVENT_PRIORITY): Promise<ReflexOutcome[]> {
    const verdict = this.admit(
      { id: `${event.kind}:${event.keyword ?? event.personId ?? ''}:${event.ts}`, priority, createdAt: event.ts },
      Date.now(),
    );
    if (verdict !== 'pass') return [];
    this.g1.take(); // 入闸即消费（G2/G3 同步内联处理，不留队列积压）
    const outcomes: ReflexOutcome[] = [];
    for (const hit of this.matchPerception(event)) {
      outcomes.push(await this.fireReflex(hit));
    }
    return outcomes;
  }

  // ─── G3 反射弧执行（越过两个模型直接执行 action） ────────────

  /** 超时保护包装（timer 及时清掉，不悬挂进程）。 */
  private static async withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('reflex action timeout')), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * G3：执行命中规则的 action（tool/speak/delegate），并把"已触发"事实广播给
   * 大小脑上下文（防裂脑）。任何失败折叠为 outcome（绝不抛出反噬感知链路）。
   */
  async fireReflex(hit: RuleHit): Promise<ReflexOutcome> {
    const { rule } = hit;
    const startedAt = Date.now();
    this.ctx.metrics?.record({
      kind: METRIC_KIND.RULE_HIT,
      refId: rule.id,
      payload: { action: rule.action.kind, source: rule.source, matched: hit.matched },
    });
    let status: ReflexOutcome['status'] = 'ok';
    let detail = '';
    const timeoutMs = this.config.g3ActionTimeoutMs;
    try {
      switch (rule.action.kind) {
        case 'tool': {
          const payload = toolPayloadSchema.parse(normalizeActionPayload(rule.action));
          if (!this.ctx.brain) throw new Error('brain 插件缺席，tool 动作无法执行');
          const result = await RuleGate.withTimeout(
            this.ctx.brain.toolExecutor.execute(payload.name, JSON.stringify(payload.args), {
              taskId: `reflex_${rule.id}`,
            }),
            timeoutMs,
          );
          detail = result.spoken.slice(0, 200);
          break;
        }
        case 'speak': {
          const payload = speakPayloadSchema.parse(rule.action.payload);
          // input.standalone 形态：订阅方是 interaction-bridge 的前台通知器（attachFrontendNotifier，interaction.noticeOnRuleHit），
          // 它只在 o5-adapter.standaloneEnabled 打开且方言支持时经 input.standalone(origin=notice) 注入语音模型，
          // 否则丢弃（v3 / realtime-plain 部署下 speak 规则只留 metrics / trace）；没有活跃语音会话时无人订阅、消息自然落空
          this.ctx.bus.publish({
            topic: BUS_TOPIC_CEREBELLUM_STANDALONE,
            priority: Math.max(rule.priority, BUS_PRIORITY.HIGH),
            summary: payload.text,
            source: 'rule-gate',
            body_ref: rule.id,
          });
          detail = payload.text.slice(0, 200);
          break;
        }
        case 'delegate': {
          const payload = delegatePayloadSchema.parse(normalizeActionPayload(rule.action));
          if (!this.ctx.brain) throw new Error('brain 插件缺席，delegate 动作无法执行');
          // 去重：schedule 命中、要委派的话就是该定时任务自己的提示词 → 定时任务到点已由任务模型在执行，不再发起第二个
          const duplicateOf = hit.cronJobId !== undefined ? this.sameAsCronPrompt(hit.cronJobId, payload.request) : undefined;
          if (duplicateOf !== undefined) {
            detail = `与定时任务 ${duplicateOf} 自己的提示词相同，定时任务到点已在执行，不重复发起`;
            break;
          }
          const task = await RuleGate.withTimeout(
            Promise.resolve(this.ctx.brain.delegate(payload.request, payload.mode ?? 'default')),
            timeoutMs,
          );
          detail = `已委派 ${task.id}`;
          break;
        }
      }
    } catch (error) {
      status = String(error).includes('reflex action timeout') ? 'timeout' : 'failed';
      detail = String(error).slice(0, 200);
    }
    const outcome: ReflexOutcome = {
      ruleId: rule.id,
      action: rule.action.kind,
      status,
      detail,
      durationMs: Date.now() - startedAt,
    };
    // 执行结果落 metrics + trace（命中日志数据源）
    this.ctx.metrics?.record({
      kind: METRIC_KIND_REFLEX_ACTION,
      refId: rule.id,
      value: outcome.durationMs,
      payload: { action: outcome.action, status: outcome.status, matched: hit.matched },
    });
    this.ctx.traceLog?.append(
      'rule-gate.g3.fired',
      `规则 ${rule.id} 反射弧执行${status === 'ok' ? '成功' : status === 'timeout' ? '超时' : '失败'}（${rule.action.kind}）`,
      outcome,
    );
    // 触发事实广播给大小脑上下文（防裂脑，§4 G3）——订阅方注入各自上下文
    this.ctx.bus.publish({
      topic: 'rule-gate.reflex.fired',
      priority: rule.priority,
      summary: `规则 ${rule.id} 已触发（${hit.matched}→${rule.action.kind}，${status}）`.slice(0, 120),
      source: 'rule-gate',
      body_ref: rule.id,
    });
    return outcome;
  }

  /** 要委派的话是否就是该定时任务自己的提示词（同口径归一后全等）；是则回定时任务 id。cron 缺席 / 任务已删回 undefined。 */
  private sameAsCronPrompt(jobId: string, request: string): string | undefined {
    const job = this.ctx.cron?.get(jobId);
    if (job === undefined) return undefined;
    return normalizePrompt(job.prompt) === normalizePrompt(request) ? jobId : undefined;
  }
}

// ─── 管理面写网关（admin-server 注入；zod 校验在此，路由只做 ApiResponse 壳） ───

/** 规则写网关：POST/PUT/DELETE /api/v1/rules + /rules/:id/enable 的实现面。 */
export function createRuleGateway(gate: RuleGate): RuleGateway {
  const parse = (input: unknown): z.infer<typeof ruleWriteSchema> => {
    const parsed = ruleWriteSchema.safeParse(input);
    if (!parsed.success) throw toAdminValidationError(parsed.error, 'rule 校验失败');
    return parsed.data;
  };
  return {
    list: () => gate.listAll(),
    listPending: () => gate.listPending(),
    enable: (id) => gate.enable(id),
    remove: (id) => gate.removeRule(id),
    create: (input) => {
      const parsed = parse(input);
      const id = parsed.id ?? `rule_${randomUUID().slice(0, 8)}`;
      if (gate.getRule(id) !== undefined) {
        throw new AdminValidationError(`rule 已存在：${id}（更新请走 PUT /rules/:id）`);
      }
      const rule: Rule = { ...parsed, id };
      gate.upsertRule(rule);
      return rule;
    },
    update: (id, input) => {
      if (gate.getRule(id) === undefined) return undefined;
      const rule: Rule = { ...parse(input), id };
      gate.upsertRule(rule);
      return rule;
    },
  };
}

export const name = 'rule-gate';
/**
 * metrics/traceLog/brain 为可选依赖：缺席时插桩静默跳过、tool/delegate 动作折叠为
 * failed outcome（speak 只依赖 bus，恒可用）。brain 与 rule-gate 互为可选依赖
 * （brain 生成规则写入 / rule-gate G3 借道工具面），运行时按 ctx 现取，无环。
 * cron 同为可选依赖：只用来读定时任务的提示词做 delegate 去重（缺席 = 不去重）。
 */
export const inject = {
  sqlite: { required: true },
  bus: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  metrics: { required: false },
  traceLog: { required: false },
  brain: { required: false },
  cron: { required: false },
};

export function apply(ctx: Context): void {
  const gate = new RuleGate(ctx);
  ctx.provide('ruleGate', gate);
  // schedule/event 规则的事件源：订阅全部总线消息做 G2 匹配（G3 异步执行，
  // 失败已在 fireReflex 内折叠；rule-gate 自身消息在 matchBusMessage 里跳过防回环）
  const unsubscribe = ctx.bus.subscribe('*', (message) => {
    for (const hit of gate.matchBusMessage(message)) {
      void gate.fireReflex(hit);
    }
  }, { subscriber: 'rule-gate' });
  ctx.on('dispose', unsubscribe);
}
