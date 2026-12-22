/**
 * canvas 插件 —— 交互式画布中心：预设模板（选择/柱状/饼状/折线）+ 后台 AI 生成的
 * 自定义沙盒页（HTML/CSS/JS）+ 收藏模板复用（canvas_templates 表，v20）。
 *
 * 契约（协议层 canvas.ts 同源注释）：**渲染代码与数据分离**——template 描述怎么画，
 * data 是唯一随复用变化的部分；收藏=存渲染源+数据示例，复用=`tpl:<id>` 只填新数据。
 *
 * 双工适配：
 * - show_canvas 立即返回（不等用户），画布经 /ws `canvas.event` 推到浏览器画布区；
 * - 用户操作走 REST 上行 → 归属任务的 brain mailbox（【画布事件】…，下一轮 ReAct 消费）——
 *   不阻塞语音流也不阻塞后台；要同步等答案用现有 ask_user；
 * - 全程不进 O5 worker（真机对未知 type 直接杀会话的红线不碰），O5 工具面零改动。
 * 旁路纪律：总线/监听失败不反噬工具执行；mailbox 明拒（任务收尾）只记录不重试。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  AdminValidationError,
  BUS_PRIORITY,
  BUS_TOPIC_CANVAS,
  CANVAS_PRESETS,
  canvasChartDataSchema,
  canvasCodeSchema,
  canvasSelectionDataSchema,
  type CanvasCenterEvent,
  type CanvasEventOutcome,
  type CanvasGateway,
  type CanvasPreset,
  type CanvasSpec,
  type CanvasTemplateRecord,
  type CanvasTemplateRef,
  type CanvasTemplateSource,
  type CanvasUserEvent,
  canvasTemplateRefSchema,
  canvasTemplateSourceSchema,
  canvasTemplateCreateSchema,
  canvasTemplateUpdateSchema,
  canvasUserEventSchema,
} from '@cpmo/protocol';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import type { BrainTool, BrainToolContext } from '../brain/tools';
import { OFFICIAL_CANVAS_TEMPLATES } from './official-templates';

declare module 'cordis' {
  interface Context {
    canvas: CanvasCenter;
  }
}

const CANVAS_SOURCE = 'canvas';
/** mailbox 里 payload 摘要的长度上限（后台模型看语义，不看全文）。 */
const EVENT_SUMMARY_CHARS = 300;
/** show_canvas 描述里内嵌的收藏模板条数上限（防 token 膨胀，全量走 list_canvas_templates）。 */
const TEMPLATE_HINT_LIMIT = 10;
/** 收藏模板引用前缀（show_canvas 的 template 参数）。 */
const TEMPLATE_REF_PREFIX = 'tpl:';

export const canvasConfigSpec = defineConfigSpec({
  namespace: 'canvas',
  label: '交互画布',
  description: '后台模型生成的可交互画布：预设图表/选择模板 + 自定义沙盒页 + 收藏复用。展示在对话页右栏画布区。',
  schema: z.object({
    allowCustomCode: z.boolean(),
    customCodeMaxKb: z.number().int().min(4).max(1024),
    maxPerSession: z.number().int().min(1).max(100),
    mailboxEventsEnabled: z.boolean(),
  }),
  defaults: {
    allowCustomCode: true,
    customCodeMaxKb: 64,
    maxPerSession: 20,
    mailboxEventsEnabled: true,
  },
  uiHints: {
    allowCustomCode: {
      label: '允许自定义代码画布',
      help: '关掉后 show_canvas 只能用预设/收藏模板（自定义 HTML/JS 在浏览器沙盒 iframe 里运行，无同源权限）。',
      tier: 'common',
    },
    customCodeMaxKb: { label: '自定义代码上限（KB）', help: 'html+css+js 合计；超限拒绝并让后台模型精简。', tier: 'advanced' },
    maxPerSession: { label: '每会话画布上限', help: '超限挤掉最旧的一张（画布区同款语义）。', tier: 'advanced' },
    mailboxEventsEnabled: {
      label: '画布事件回流后台',
      help: '用户在画布上的操作（选择/提交/游戏结果）以【画布事件】追加进归属任务，下一轮后台模型可见。',
      tier: 'common',
    },
  },
});

/** show 入口的入参（brain 工具与调试路由共用；context 里的任务/会话归属优先）。 */
const showInputSchema = z.object({
  template: z.string().min(1),
  title: z.string().min(1).max(80),
  description: z.string().max(300).optional(),
  data: z.unknown().optional(),
  code: canvasCodeSchema.optional(),
  interactive: z.boolean().optional(),
  replace_canvas_id: z.string().optional(),
  session_id: z.string().optional(),
  task_id: z.string().optional(),
});

const updateInputSchema = z.object({
  canvas_id: z.string().min(1),
  data: z.unknown(),
  title: z.string().min(1).max(80).optional(),
});

const favoriteInputSchema = z.object({
  canvas_id: z.string().optional(),
  name: z.string().min(1).max(60).optional(),
});

interface TemplateRow {
  id: string;
  name: string;
  source_json: string;
  data_example_json: string;
  usage_count: number;
  created_at: number;
  updated_at: number;
}

/** 实例台账保有量（全局；超过阈值裁最旧——历史画布的存量护栏）。 */
const INSTANCES_KEEP = 500;
const INSTANCES_PRUNE_AT = 600;

interface InstanceRow {
  canvas_id: string;
  session_id: string | null;
  task_id: string | null;
  title: string;
  description: string | null;
  template_json: string;
  data_json: string;
  data_version: number;
  interactive: number;
  state: string;
  last_event_json: string | null;
  created_at: number;
  updated_at: number;
}

/** DB 行 → CanvasSpec（坏行防御：template 解析失败回 null，坏画布不出台账）。 */
function rowToCanvas(row: InstanceRow): CanvasSpec | null {
  const template = canvasTemplateRefSchema.safeParse(JSON.parse(row.template_json));
  if (!template.success) return null;
  const lastEvent = row.last_event_json !== null ? (JSON.parse(row.last_event_json) as CanvasSpec['lastEvent']) : undefined;
  return {
    canvasId: row.canvas_id,
    ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    title: row.title,
    ...(row.description !== null ? { description: row.description } : {}),
    template: template.data,
    data: JSON.parse(row.data_json) as unknown,
    dataVersion: row.data_version,
    interactive: row.interactive !== 0,
    state: (['active', 'submitted', 'archived'] as const).includes(row.state as CanvasSpec['state']) ? (row.state as CanvasSpec['state']) : 'archived',
    ...(lastEvent !== undefined ? { lastEvent } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTemplateRecord(row: TemplateRow): CanvasTemplateRecord {
  const source = canvasTemplateSourceSchema.safeParse(JSON.parse(row.source_json));
  return {
    id: row.id,
    name: row.name,
    // 库里坏行（手改/降级）折叠为占位 preset——列表不炸，复用时再报不可用
    source: source.success ? source.data : { kind: 'preset', preset: 'bar' },
    dataExample: JSON.parse(row.data_example_json) as unknown,
    usageCount: row.usage_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 预设数据校验（返回错误文案；通过回 undefined）。 */
function validatePresetData(preset: CanvasPreset, data: unknown): string | undefined {
  const schema = preset === 'selection' ? canvasSelectionDataSchema : canvasChartDataSchema;
  const parsed = schema.safeParse(data);
  if (parsed.success) return undefined;
  return `${preset} 模板的数据不合法：${parsed.error.issues[0]?.message ?? '形状错误'}`;
}

/** payload → 一句话摘要（mailbox / lastEvent 用）。 */
function summarizePayload(payload: unknown): string {
  if (payload === undefined || payload === null) return '';
  let text: string;
  if (typeof payload === 'string') text = payload;
  else {
    try {
      text = JSON.stringify(payload);
    } catch {
      text = String(payload);
    }
  }
  return text.length > EVENT_SUMMARY_CHARS ? `${text.slice(0, EVENT_SUMMARY_CHARS)}…` : text;
}

/** 画布事件回流所需的 brain 窄面（结构化依赖：BrainCenter 天然满足，测试可注入假件）。 */
export interface CanvasBrainLink {
  send(taskId: string, message: string): { sent: boolean };
  latestActive(sessionId?: string): { id: string } | undefined;
}

export class CanvasCenter extends ConfigurablePlugin<typeof canvasConfigSpec.schema> {
  /** 活跃画布工作集（会话内 ring ≤maxPerSession）；全量事实在 canvas_instances 表——历史会话/重启后照样可查。 */
  private readonly instances = new Map<string, CanvasSpec>();
  /** 沙盒报错事件的节流（每画布只回流一条，防坏代码刷屏 mailbox）。 */
  private readonly errorReported = new Set<string>();
  private readonly listeners = new Set<(event: CanvasCenterEvent) => void>();
  /** brain 可选依赖（apply 的 ctx.inject 回调里挂上；缺席=画布事件只记录不回流）。 */
  private brain: CanvasBrainLink | undefined;

  constructor(ctx: Context) {
    super(ctx, canvasConfigSpec);
  }

  attachBrain(brain: CanvasBrainLink): void {
    this.brain = brain;
  }

  // ─── 展示 / 更新 ─────────────────────────────────────────────

  /** 展示画布（brain show_canvas / 调试路由共用入口）。校验失败抛 AdminValidationError。 */
  show(rawInput: unknown, context?: BrainToolContext): CanvasSpec {
    if (!this.enabled) throw new AdminValidationError('画布中心已停用（配置 canvas.enabled）');
    const parsed = showInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new AdminValidationError(`show_canvas 参数不合法：${parsed.error.issues[0]?.message ?? '形状错误'}`);
    }
    const input = parsed.data;
    const template = this.resolveTemplate(input.template, input.code);
    const dataError = this.validateData(template, input.data ?? null);
    if (dataError !== undefined) throw new AdminValidationError(dataError);

    const sessionId = context?.sessionId ?? input.session_id;
    const taskId = context?.taskId ?? input.task_id;
    const now = Date.now();
    const existing = input.replace_canvas_id !== undefined ? this.getInstance(input.replace_canvas_id) : undefined;
    const canvas: CanvasSpec = {
      canvasId: existing?.canvasId ?? `cv_${randomUUID().slice(0, 8)}`,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      title: input.title,
      ...(input.description !== undefined ? { description: input.description } : {}),
      template,
      data: input.data ?? null,
      // 数据版本只随 show/updateData 递增（用户操作不动它——防前端沙盒把提交回声当数据更新重置模板）
      dataVersion: (existing?.dataVersion ?? 0) + 1,
      interactive: input.interactive ?? true,
      state: 'active',
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.instances.set(canvas.canvasId, canvas);
    this.errorReported.delete(canvas.canvasId);
    this.persist(canvas);
    this.pruneInstances();
    this.evictOverflow(sessionId);
    this.emit(existing !== undefined ? { type: 'updated', canvas } : { type: 'shown', canvas });
    return canvas;
  }

  /** 只换数据不换渲染代码（分离契约的直接收益；预设/收藏预设仍走数据校验）。 */
  updateData(canvasId: string, data: unknown, title?: string): CanvasSpec {
    const existing = this.getInstance(canvasId);
    if (existing === undefined) throw new AdminValidationError(`找不到画布 ${canvasId}（可能已被清理）`);
    const dataError = this.validateData(existing.template, data);
    if (dataError !== undefined) throw new AdminValidationError(dataError);
    const canvas: CanvasSpec = {
      ...existing,
      data,
      dataVersion: existing.dataVersion + 1,
      ...(title !== undefined ? { title } : {}),
      state: 'active',
      updatedAt: Date.now(),
    };
    if (this.instances.has(canvasId)) this.instances.set(canvasId, canvas);
    this.persist(canvas);
    this.emit({ type: 'updated', canvas });
    return canvas;
  }

  /**
   * 会话被删除（canvas_instances 行已由交互桥在事务里删掉）后把这些会话 / 任务的画布移出活跃工作集——
   * 否则迟到的用户操作或数据更新会经 persist 把已删的实例 upsert 回库。
   */
  forgetSessions(sessionIds: readonly string[], taskIds: readonly string[] = []): void {
    const sessions = new Set(sessionIds);
    const tasks = new Set(taskIds);
    for (const [canvasId, canvas] of [...this.instances]) {
      const owned = (canvas.sessionId !== undefined && sessions.has(canvas.sessionId)) || (canvas.taskId !== undefined && tasks.has(canvas.taskId));
      if (!owned) continue;
      this.instances.delete(canvasId);
      this.errorReported.delete(canvasId);
    }
  }

  /** 画布列表（DB 为全量事实源：历史会话的画布也在；内存只是活跃工作集）。 */
  list(sessionId?: string): CanvasSpec[] {
    const rows = (
      sessionId !== undefined
        ? this.ctx.sqlite.db.prepare('SELECT * FROM canvas_instances WHERE session_id = ? ORDER BY created_at ASC').all(sessionId)
        : this.ctx.sqlite.db.prepare('SELECT * FROM canvas_instances ORDER BY created_at DESC LIMIT 200').all()
    ) as InstanceRow[];
    const canvases = rows.map(rowToCanvas).filter((canvas): canvas is CanvasSpec => canvas !== null);
    return sessionId !== undefined ? canvases : canvases.reverse();
  }

  // ─── 用户操作上行 ────────────────────────────────────────────

  /** 浏览器操作（REST 已过 canvasUserEventSchema）：记实例 + 按归属进 brain mailbox。历史画布（不在内存）也可交互，只是多半无任务可回流。 */
  handleUserEvent(canvasId: string, event: CanvasUserEvent): CanvasEventOutcome {
    const instance = this.getInstance(canvasId);
    if (instance === undefined) return { accepted: false, forwarded: false, reason: `找不到画布 ${canvasId}` };
    const ts = event.ts ?? Date.now();
    const summary = summarizePayload(event.payload);
    const updated: CanvasSpec = {
      ...instance,
      lastEvent: { action: event.action, summary, ts },
      state: event.final === true ? 'submitted' : instance.state,
      updatedAt: ts,
    };
    if (this.instances.has(canvasId)) this.instances.set(canvasId, updated);
    this.persist(updated);
    this.emit({ type: 'updated', canvas: updated });

    if (!updated.interactive || !this.config.mailboxEventsEnabled) return { accepted: true, forwarded: false };
    if (event.action === 'error') {
      // 沙盒代码报错：每画布只回流一条（后台模型可据此修代码重发；坏代码循环报错不刷屏）
      if (this.errorReported.has(canvasId)) return { accepted: true, forwarded: false, reason: 'error 已回流过' };
      this.errorReported.add(canvasId);
    }
    const text = `【画布事件】画布「${updated.title}」（canvas_id=${canvasId}）：${event.action}${summary !== '' ? ` ${summary}` : ''}${event.final === true ? '（用户已提交）' : ''}`;
    const forwarded = this.forwardToBrain(updated, text);
    return { accepted: true, forwarded };
  }

  // ─── 收藏模板 ────────────────────────────────────────────────

  favorite(canvasId: string | undefined, name?: string): CanvasTemplateRecord {
    const instance = canvasId !== undefined ? this.instances.get(canvasId) : this.latestInstance();
    if (instance === undefined) {
      throw new AdminValidationError(canvasId !== undefined ? `找不到画布 ${canvasId}` : '当前没有可收藏的画布');
    }
    // 本就来自收藏模板：返回既有记录（可顺带改名），不重复建
    if (instance.template.kind === 'library') {
      const existing = this.templateGet(instance.template.templateId);
      if (existing !== undefined) {
        return name !== undefined ? (this.renameTemplate(existing.id, name) ?? existing) : existing;
      }
    }
    const source: CanvasTemplateSource =
      instance.template.kind === 'preset'
        ? { kind: 'preset', preset: instance.template.preset }
        : instance.template.kind === 'custom'
          ? { kind: 'custom', code: instance.template.code }
          : instance.template.resolved;
    const now = Date.now();
    const record: CanvasTemplateRecord = {
      id: `tpl_${randomUUID().slice(0, 8)}`,
      name: name ?? instance.title,
      source,
      dataExample: instance.data,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.sqlite.db
      .prepare('INSERT INTO canvas_templates (id, name, source_json, data_example_json, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run(record.id, record.name, JSON.stringify(record.source), JSON.stringify(record.dataExample ?? null), now, now);
    this.emit({ type: 'template.saved', template: record });
    return record;
  }

  templates(): CanvasTemplateRecord[] {
    const rows = this.ctx.sqlite.db.prepare('SELECT * FROM canvas_templates ORDER BY updated_at DESC').all() as TemplateRow[];
    return rows.map(toTemplateRecord);
  }

  templateGet(id: string): CanvasTemplateRecord | undefined {
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM canvas_templates WHERE id = ?').get(id) as TemplateRow | undefined;
    return row !== undefined ? toTemplateRecord(row) : undefined;
  }

  renameTemplate(id: string, name: string): CanvasTemplateRecord | undefined {
    return this.updateTemplate(id, { name });
  }

  /** 手建模板（管理页「画布模板库」；custom 代码走同一体积闸，dataExample 缺省 null=免灌数据直接可跑）。 */
  createTemplate(input: unknown): CanvasTemplateRecord {
    const parsed = canvasTemplateCreateSchema.safeParse(input);
    if (!parsed.success) throw new AdminValidationError(`模板不合法：${parsed.error.issues[0]?.message ?? '形状错误'}`);
    this.assertSourceWithinCap(parsed.data.source);
    const now = Date.now();
    const record: CanvasTemplateRecord = {
      id: `tpl_${randomUUID().slice(0, 8)}`,
      name: parsed.data.name,
      source: parsed.data.source,
      dataExample: parsed.data.dataExample ?? null,
      usageCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.ctx.sqlite.db
      .prepare('INSERT INTO canvas_templates (id, name, source_json, data_example_json, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
      .run(record.id, record.name, JSON.stringify(record.source), JSON.stringify(record.dataExample ?? null), now, now);
    this.emit({ type: 'template.saved', template: record });
    return record;
  }

  /** 编辑模板：名字/渲染源/数据示例任意子集（dataExample 以键存在与否表达「是否更新」）。 */
  updateTemplate(id: string, patch: unknown): CanvasTemplateRecord | undefined {
    const existing = this.templateGet(id);
    if (existing === undefined) return undefined;
    const parsed = canvasTemplateUpdateSchema.safeParse(patch);
    if (!parsed.success) throw new AdminValidationError(`模板改动不合法：${parsed.error.issues[0]?.message ?? '形状错误'}`);
    if (parsed.data.source !== undefined) this.assertSourceWithinCap(parsed.data.source);
    const hasExample = typeof patch === 'object' && patch !== null && 'dataExample' in (patch as Record<string, unknown>);
    const next: CanvasTemplateRecord = {
      ...existing,
      name: parsed.data.name ?? existing.name,
      source: parsed.data.source ?? existing.source,
      dataExample: hasExample ? (parsed.data.dataExample ?? null) : existing.dataExample,
      updatedAt: Date.now(),
    };
    this.ctx.sqlite.db
      .prepare('UPDATE canvas_templates SET name = ?, source_json = ?, data_example_json = ?, updated_at = ? WHERE id = ?')
      .run(next.name, JSON.stringify(next.source), JSON.stringify(next.dataExample ?? null), next.updatedAt, id);
    this.emit({ type: 'template.saved', template: next });
    return next;
  }

  /** custom 渲染源体积闸（show 的 custom 分支与模板增/改共用同一把尺）。 */
  private assertSourceWithinCap(source: CanvasTemplateSource): void {
    if (source.kind !== 'custom') return;
    const bytes = Buffer.byteLength(source.code.html + (source.code.css ?? '') + (source.code.js ?? ''), 'utf8');
    const maxBytes = this.config.customCodeMaxKb * 1024;
    if (bytes > maxBytes) throw new AdminValidationError(`自定义代码 ${Math.ceil(bytes / 1024)}KB 超上限 ${this.config.customCodeMaxKb}KB，请精简（数据不要写进代码，走 data）`);
  }

  removeTemplate(id: string): boolean {
    const removed = this.ctx.sqlite.db.prepare('DELETE FROM canvas_templates WHERE id = ?').run(id).changes > 0;
    if (removed) this.emit({ type: 'template.removed', templateId: id });
    return removed;
  }

  /** show_canvas 描述里的收藏模板提示（≤10 条：id=名字；全量细节走 list_canvas_templates）。 */
  templateHints(): string {
    const rows = this.ctx.sqlite.db
      .prepare('SELECT id, name FROM canvas_templates ORDER BY updated_at DESC LIMIT ?')
      .all(TEMPLATE_HINT_LIMIT) as Array<Pick<TemplateRow, 'id' | 'name'>>;
    if (rows.length === 0) return '';
    return rows.map((row) => `${TEMPLATE_REF_PREFIX}${row.id}=${row.name}`).join('、');
  }

  subscribe(listener: (event: CanvasCenterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ─── 内部 ────────────────────────────────────────────────────

  /** template 参数（预设名 / 'custom' / 'tpl:<id>'）→ 渲染器引用；custom 走开关与体积闸。 */
  private resolveTemplate(templateArg: string, code?: z.infer<typeof canvasCodeSchema>): CanvasTemplateRef {
    if ((CANVAS_PRESETS as readonly string[]).includes(templateArg)) {
      return { kind: 'preset', preset: templateArg as CanvasPreset };
    }
    if (templateArg === 'custom') {
      if (!this.config.allowCustomCode) throw new AdminValidationError('自定义代码画布已关闭（配置 canvas.allowCustomCode），请改用预设或收藏模板');
      if (code === undefined) throw new AdminValidationError('template=custom 需要 code（{html, css?, js?, height?}），且代码只能从 CANVAS.data 读数据');
      const bytes = Buffer.byteLength(code.html + (code.css ?? '') + (code.js ?? ''), 'utf8');
      const maxBytes = this.config.customCodeMaxKb * 1024;
      if (bytes > maxBytes) throw new AdminValidationError(`自定义代码 ${Math.ceil(bytes / 1024)}KB 超上限 ${this.config.customCodeMaxKb}KB，请精简（数据不要写进代码，走 data 参数）`);
      return { kind: 'custom', code };
    }
    if (templateArg.startsWith(TEMPLATE_REF_PREFIX)) {
      const templateId = templateArg.slice(TEMPLATE_REF_PREFIX.length);
      const record = this.templateGet(templateId);
      if (record === undefined) throw new AdminValidationError(`找不到收藏模板 ${templateId}（用 list_canvas_templates 查在册模板）`);
      this.ctx.sqlite.db.prepare('UPDATE canvas_templates SET usage_count = usage_count + 1 WHERE id = ?').run(templateId);
      return { kind: 'library', templateId, resolved: record.source };
    }
    throw new AdminValidationError(`未知模板「${templateArg}」：可用 ${CANVAS_PRESETS.join('/')}/custom/${TEMPLATE_REF_PREFIX}<id>`);
  }

  /** 预设（含收藏里的预设）数据校验；custom 不校验形状（代码自解释）。 */
  private validateData(template: CanvasTemplateRef, data: unknown): string | undefined {
    const preset =
      template.kind === 'preset' ? template.preset : template.kind === 'library' && template.resolved.kind === 'preset' ? template.resolved.preset : undefined;
    if (preset === undefined) return undefined;
    return validatePresetData(preset, data);
  }

  /** 会话内活跃画布超上限：只裁内存工作集（DB 历史行保留——「历史会话看得到画布」的底）。 */
  private evictOverflow(sessionId: string | undefined): void {
    const scoped = [...this.instances.values()]
      .filter((canvas) => canvas.sessionId === sessionId)
      .sort((a, b) => a.createdAt - b.createdAt);
    const overflow = scoped.length - this.config.maxPerSession;
    for (let index = 0; index < overflow; index++) {
      const victim = scoped[index];
      if (victim === undefined) break;
      this.instances.delete(victim.canvasId);
      this.errorReported.delete(victim.canvasId);
    }
  }

  /** 最近一张画布（favorite 缺省目标）：活跃工作集优先，重启后退回 DB 最新。 */
  private latestInstance(): CanvasSpec | undefined {
    let latest: CanvasSpec | undefined;
    for (const canvas of this.instances.values()) {
      // >=：同毫秒创建时后插入者胜出（Map 保插入序）
      if (latest === undefined || canvas.createdAt >= latest.createdAt) latest = canvas;
    }
    if (latest !== undefined) return latest;
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM canvas_instances ORDER BY created_at DESC LIMIT 1').get() as InstanceRow | undefined;
    return row !== undefined ? (rowToCanvas(row) ?? undefined) : undefined;
  }

  /** 实例取用：内存（活跃）优先，退 DB（历史/重启后）。 */
  private getInstance(canvasId: string): CanvasSpec | undefined {
    const live = this.instances.get(canvasId);
    if (live !== undefined) return live;
    const row = this.ctx.sqlite.db.prepare('SELECT * FROM canvas_instances WHERE canvas_id = ?').get(canvasId) as InstanceRow | undefined;
    return row !== undefined ? (rowToCanvas(row) ?? undefined) : undefined;
  }

  /** 实例写穿（show/update/用户事件同步落库；better-sqlite3 同步，list 读 DB 即一致）。 */
  private persist(canvas: CanvasSpec): void {
    this.ctx.sqlite.db
      .prepare(
        `INSERT INTO canvas_instances (canvas_id, session_id, task_id, title, description, template_json, data_json, data_version, interactive, state, last_event_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(canvas_id) DO UPDATE SET session_id=excluded.session_id, task_id=excluded.task_id, title=excluded.title, description=excluded.description,
           template_json=excluded.template_json, data_json=excluded.data_json, data_version=excluded.data_version, interactive=excluded.interactive,
           state=excluded.state, last_event_json=excluded.last_event_json, updated_at=excluded.updated_at`,
      )
      .run(
        canvas.canvasId,
        canvas.sessionId ?? null,
        canvas.taskId ?? null,
        canvas.title,
        canvas.description ?? null,
        JSON.stringify(canvas.template),
        JSON.stringify(canvas.data ?? null),
        canvas.dataVersion,
        canvas.interactive ? 1 : 0,
        canvas.state,
        canvas.lastEvent !== undefined ? JSON.stringify(canvas.lastEvent) : null,
        canvas.createdAt,
        canvas.updatedAt,
      );
  }

  /** 存量护栏：超过阈值裁最旧（迟滞设计：600 才动手、裁回 500，避免每次 show 都数）。 */
  private pruneInstances(): void {
    const count = (this.ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM canvas_instances').get() as { n: number }).n;
    if (count <= INSTANCES_PRUNE_AT) return;
    this.ctx.sqlite.db
      .prepare('DELETE FROM canvas_instances WHERE canvas_id IN (SELECT canvas_id FROM canvas_instances ORDER BY created_at ASC LIMIT ?)')
      .run(count - INSTANCES_KEEP);
  }

  /** 一键恢复官方模板：被删的补回、被改的覆盖（usage_count 保留；updated_at=当下）。 */
  restoreOfficialTemplates(): CanvasTemplateRecord[] {
    const now = Date.now();
    const upsert = this.ctx.sqlite.db.prepare(
      `INSERT INTO canvas_templates (id, name, source_json, data_example_json, usage_count, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name=excluded.name, source_json=excluded.source_json, data_example_json=excluded.data_example_json, updated_at=excluded.updated_at`,
    );
    const restored: CanvasTemplateRecord[] = [];
    for (const official of OFFICIAL_CANVAS_TEMPLATES) {
      upsert.run(official.id, official.name, JSON.stringify(official.source), JSON.stringify(official.dataExample ?? null), now, now);
      const record = this.templateGet(official.id);
      if (record !== undefined) {
        restored.push(record);
        this.emit({ type: 'template.saved', template: record });
      }
    }
    return restored;
  }

  /** 画布事件 → 归属任务 mailbox；产出任务已收尾则退回会话内最新活跃任务；都没有=只记录。 */
  private forwardToBrain(canvas: CanvasSpec, text: string): boolean {
    const brain = this.brain;
    if (brain === undefined) return false;
    if (canvas.taskId !== undefined) {
      const outcome = brain.send(canvas.taskId, text);
      if (outcome.sent) return true;
    }
    const fallback = brain.latestActive(canvas.sessionId);
    if (fallback !== undefined && fallback.id !== canvas.taskId) {
      return brain.send(fallback.id, text).sent;
    }
    return false;
  }

  private emit(event: CanvasCenterEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 旁路纪律
      }
    }
    try {
      const canvas = 'canvas' in event ? event.canvas : undefined;
      this.ctx.bus.publish({
        topic: BUS_TOPIC_CANVAS,
        priority: BUS_PRIORITY.NORMAL,
        summary: `${event.type}:${canvas !== undefined ? canvas.template.kind : ''}`,
        body_ref: canvas?.canvasId ?? ('canvasId' in event ? event.canvasId : 'templateId' in event ? event.templateId : ''),
        source: CANVAS_SOURCE,
        ...(canvas?.sessionId !== undefined ? { session_id: canvas.sessionId } : {}),
      });
    } catch {
      // 旁路纪律：总线失败不反噬画布流程
    }
  }
}

// ─── brain 工具面（show/update/favorite/list） ─────────────────

/** 预设数据形状速记（工具描述用，一次写清防模型猜错）。 */
const DATA_SHAPE_HINT =
  'data 形状：selection={mode:"single"|"multiple",options:[{id,label,description?,emoji?}]}；' +
  'bar/pie/line={points:[{label,value}]} 或多序列 {categories:[…],series:[{name,values:[…]}]}（pie 只认单序列）';

export function createCanvasTools(center: CanvasCenter): BrainTool[] {
  const availability = (): { status: 'ok' | 'disabled'; detail: string } =>
    center.enabled ? { status: 'ok', detail: '画布展示在对话页右栏画布区' } : { status: 'disabled', detail: '画布中心已停用' };

  const showCanvas: BrainTool = {
    // definition 用 getter：每轮 chat 现算，收藏模板名单跟库走（BrainToolExecutor.definitions() 每轮取一次）
    get definition() {
      const hints = center.templateHints();
      return {
        type: 'function' as const,
        function: {
          name: 'show_canvas',
          description:
            '在用户界面展示一块交互画布（比卡片更重的富展示：图表/选择/自定义页/小游戏）。' +
            `template 可选 selection/bar/pie/line/custom/tpl:<id>。${DATA_SHAPE_HINT}。` +
            'custom 时必须传 code：{html,css?,js?,height?}，**代码只能从沙盒运行时 CANVAS.data 读数据、用 CANVAS.onData(cb) 收更新、用 CANVAS.emit(action,payload) 上报**，' +
            '严禁把数据写死进 HTML（否则换数据复用会失效）；自足演示（教学/游戏）可不用 data。演示结束时 emit("submit",结果)——画布定格并出「重新运行」。' +
            '展示后立即返回，不等用户；用户操作会以【画布事件】追加进本任务。' +
            (hints !== '' ? `已收藏模板（复用时 template 填 tpl:<id>，data 照模板示例形状）：${hints}。` : ''),
          parameters: {
            type: 'object',
            properties: {
              template: { type: 'string', description: 'selection|bar|pie|line|custom|tpl:<收藏模板id>' },
              title: { type: 'string', description: '画布标题（画布区列表显示）' },
              description: { type: 'string', description: '一句话说明（可选）' },
              data: { type: 'object', description: '模板数据（渲染代码与数据分离：复用同款画布时只换这里）' },
              code: {
                type: 'object',
                description: 'template=custom 时的渲染代码 {html,css,js,height}；只从 CANVAS.data 读数据',
                properties: {
                  html: { type: 'string' },
                  css: { type: 'string' },
                  js: { type: 'string' },
                  height: { type: 'number', description: 'iframe 高度 px（默认 320）' },
                },
              },
              interactive: { type: 'boolean', description: '用户操作是否回传后台（默认 true）' },
              replace_canvas_id: { type: 'string', description: '替换已展示的画布（修代码重发/整体翻新时用）' },
            },
            required: ['template', 'title'],
          },
        },
      };
    },
    availability,
    async execute(args, context) {
      try {
        const canvas = center.show(args, context);
        return {
          spoken: `[画布已展示] 「${canvas.title}」canvas_id=${canvas.canvasId}（${describeTemplate(canvas.template)}）。用户操作会以【画布事件】消息送达本任务；无需等待，继续你的工作。`,
        };
      } catch (error) {
        return { spoken: `[画布失败] ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const updateCanvas: BrainTool = {
    definition: {
      type: 'function',
      function: {
        name: 'update_canvas',
        description: '只换画布数据不换渲染代码（刷新图表数值/换一批选项/给自定义页喂新状态）。目标画布必须还在画布区。',
        parameters: {
          type: 'object',
          properties: {
            canvas_id: { type: 'string', description: 'show_canvas 返回的 canvas_id' },
            data: { type: 'object', description: '新数据（形状同该画布模板）' },
            title: { type: 'string', description: '顺带改标题（可选）' },
          },
          required: ['canvas_id', 'data'],
        },
      },
    },
    availability,
    async execute(args) {
      const parsed = updateInputSchema.safeParse(args);
      if (!parsed.success) return { spoken: `[参数错误] update_canvas：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      try {
        const canvas = center.updateData(parsed.data.canvas_id, parsed.data.data, parsed.data.title);
        return { spoken: `[画布已更新] 「${canvas.title}」canvas_id=${canvas.canvasId} 的数据已刷新。` };
      } catch (error) {
        return { spoken: `[画布失败] ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const favoriteCanvas: BrainTool = {
    definition: {
      type: 'function',
      function: {
        name: 'favorite_canvas',
        description: '把画布收藏为可复用模板（用户说「收藏这个画布/帮我收藏」时调用）。缺省收藏最近展示的一张；之后 show_canvas 用 tpl:<id> 只填数据即可复现。',
        parameters: {
          type: 'object',
          properties: {
            canvas_id: { type: 'string', description: '要收藏的画布（缺省=最近一张）' },
            name: { type: 'string', description: '模板名（缺省用画布标题）' },
          },
        },
      },
    },
    availability,
    async execute(args) {
      const parsed = favoriteInputSchema.safeParse(args);
      if (!parsed.success) return { spoken: `[参数错误] favorite_canvas：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      try {
        const record = center.favorite(parsed.data.canvas_id, parsed.data.name);
        return { spoken: `[已收藏] 模板「${record.name}」（tpl:${record.id}）。下次 show_canvas 用 template="tpl:${record.id}" 填同形状 data 即可复现。` };
      } catch (error) {
        return { spoken: `[收藏失败] ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };

  const listTemplates: BrainTool = {
    definition: {
      type: 'function',
      function: {
        name: 'list_canvas_templates',
        description: '列出收藏的画布模板（id/名字/数据示例）。要复用某模板时先看它的数据示例形状，再 show_canvas(template="tpl:<id>")。',
        parameters: { type: 'object', properties: {} },
      },
    },
    availability,
    async execute() {
      const templates = center.templates();
      if (templates.length === 0) return { spoken: '[模板] 还没有收藏的画布模板。' };
      const lines = templates.map((record) => {
        const example = summarizePayload(record.dataExample);
        return `tpl:${record.id}「${record.name}」（${describeSource(record.source)}，用过 ${record.usageCount} 次）数据示例：${example === '' ? '（空）' : example}`;
      });
      return { spoken: `[模板] 共 ${templates.length} 个：\n${lines.join('\n')}` };
    },
  };

  return [showCanvas, updateCanvas, favoriteCanvas, listTemplates];
}

function describeTemplate(template: CanvasTemplateRef): string {
  if (template.kind === 'preset') return `预设 ${template.preset}`;
  if (template.kind === 'custom') return '自定义沙盒页';
  return `收藏模板 ${template.templateId}`;
}

function describeSource(source: CanvasTemplateSource): string {
  return source.kind === 'preset' ? `预设 ${source.preset}` : '自定义沙盒页';
}

// ─── 网关（admin-server 注入） ─────────────────────────────────

export function createCanvasGateway(center: CanvasCenter): CanvasGateway {
  return {
    list: (sessionId) => center.list(sessionId),
    templates: () => center.templates(),
    event: (canvasId, event) => {
      const parsed = canvasUserEventSchema.safeParse(event);
      if (!parsed.success) return { accepted: false, forwarded: false, reason: parsed.error.issues[0]?.message ?? '事件形状不合法' };
      return center.handleUserEvent(canvasId, parsed.data);
    },
    favorite: (canvasId, name) => center.favorite(canvasId, name),
    createTemplate: (input) => center.createTemplate(input),
    updateTemplate: (templateId, patch) => center.updateTemplate(templateId, patch),
    removeTemplate: (templateId) => center.removeTemplate(templateId),
    restoreOfficialTemplates: () => center.restoreOfficialTemplates(),
    show: (input) => center.show(input),
    subscribe: (listener) => center.subscribe(listener),
  };
}

export const name = 'canvas';
export const inject = {
  bus: { required: true },
  sqlite: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  brain: { required: false },
};

export function apply(ctx: Context): void {
  const center = new CanvasCenter(ctx);
  ctx.provide('canvas', center);
  // 画布工具注册进大脑工具面 + 挂 mailbox 回流引用（brain 缺席时静默——精简测试上下文）
  ctx.inject(['brain'], (scoped) => {
    center.attachBrain(scoped.brain);
    for (const tool of createCanvasTools(center)) scoped.brain.toolExecutor.register(tool, 'builtin');
  });
}
