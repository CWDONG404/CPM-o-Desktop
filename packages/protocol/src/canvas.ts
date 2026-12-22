/**
 * 交互式画布（canvas）：比卡片（card）重一档的富交互面——预设模板（选择/柱状/饼状/折线）
 * + 后台 AI 生成的自定义沙盒页（HTML/CSS/JS，前端 iframe allow-scripts 渲染）+ 收藏模板复用。
 *
 * 核心契约：**渲染代码与数据分离**。`template` 描述怎么画（预设名 / custom 代码 / 收藏模板引用），
 * `data` 是唯一随复用变化的部分——收藏一张画布=存 template + 数据示例；下次后台模型
 * `show_canvas { template:'tpl:<id>', data:… }` 只填数据即可复现同款画布。
 *
 * 通道（刻意不走 /ws/interaction 会话双工帧，绝不进 O5 worker）：
 * - 下行：core canvas 插件 subscribe → 管理 WS `/ws` `{type:'canvas.event', data:CanvasCenterEvent}`
 *   （同 user-prompt 的 `prompt.event` 先例）；挂载/重连 GET /canvas 拉存量。
 * - 上行：用户操作走 REST `POST /canvas/:id/event`；语义事件按归属任务进 brain mailbox
 *   （【画布事件】…，下一轮 ReAct 消费——不阻塞语音流，也不阻塞后台）。
 */
import { z } from 'zod';

// ─── 预设模板与数据形状 ───────────────────────────────────────

export const CANVAS_PRESETS = ['selection', 'bar', 'pie', 'line'] as const;
export type CanvasPreset = (typeof CANVAS_PRESETS)[number];

/** selection 预设的数据：单/多选卡片组。 */
export const canvasSelectionDataSchema = z.object({
  mode: z.enum(['single', 'multiple']).default('single'),
  options: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        label: z.string().min(1).max(120),
        description: z.string().max(300).optional(),
        emoji: z.string().max(8).optional(),
      }),
    )
    .min(1)
    .max(24),
  /** multiple 模式下最多可选几个（缺省不限）。 */
  maxSelect: z.number().int().min(1).optional(),
});
export type CanvasSelectionData = z.infer<typeof canvasSelectionDataSchema>;

/**
 * 图表预设（bar/pie/line）的数据：单序列用 points；多序列用 categories+series（pie 只认单序列）。
 * 两种形状都合法，渲染器自行归一。
 */
export const canvasChartDataSchema = z
  .object({
    points: z.array(z.object({ label: z.string().max(60), value: z.number() })).max(60).optional(),
    categories: z.array(z.string().max(60)).max(60).optional(),
    series: z
      .array(z.object({ name: z.string().max(60), values: z.array(z.number()).max(60) }))
      .max(8)
      .optional(),
    /** 数值单位（坐标轴/图例标注用，如 "ms" / "%" / "元"）。 */
    unit: z.string().max(16).optional(),
  })
  .refine((value) => (value.points?.length ?? 0) > 0 || ((value.categories?.length ?? 0) > 0 && (value.series?.length ?? 0) > 0), {
    message: '图表数据需要 points（单序列）或 categories+series（多序列）',
  });
export type CanvasChartData = z.infer<typeof canvasChartDataSchema>;

// ─── 自定义代码与模板引用 ─────────────────────────────────────

/**
 * custom 画布的渲染代码。契约（工具描述与运行时共同约束）：
 * 代码**只能**从沙盒运行时 `CANVAS.data` 读数据、`CANVAS.onData` 收数据更新，
 * 禁止把数据写死进 HTML——否则 update_canvas 只换数据与收藏复用都会失效。
 */
export const canvasCodeSchema = z.object({
  html: z.string().min(1),
  css: z.string().optional(),
  js: z.string().optional(),
  /** 沙盒 iframe 高度（px；缺省 320，运行时可 CANVAS.height() 自调）。 */
  height: z.number().int().min(120).max(1600).optional(),
});
export type CanvasCode = z.infer<typeof canvasCodeSchema>;

/** 收藏模板的渲染源（预设名或 custom 代码——收藏时把 template 折叠成这个）。 */
export const canvasTemplateSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), preset: z.enum(CANVAS_PRESETS) }),
  z.object({ kind: z.literal('custom'), code: canvasCodeSchema }),
]);
export type CanvasTemplateSource = z.infer<typeof canvasTemplateSourceSchema>;

/** 画布的渲染器引用：library 下发前由服务端展开 resolved（前端不用二次拉取）。 */
export const canvasTemplateRefSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('preset'), preset: z.enum(CANVAS_PRESETS) }),
  z.object({ kind: z.literal('custom'), code: canvasCodeSchema }),
  z.object({ kind: z.literal('library'), templateId: z.string().min(1), resolved: canvasTemplateSourceSchema }),
]);
export type CanvasTemplateRef = z.infer<typeof canvasTemplateRefSchema>;

// ─── 画布实例（wire 承载） ────────────────────────────────────

export const CANVAS_STATES = ['active', 'submitted', 'archived'] as const;
export type CanvasState = (typeof CANVAS_STATES)[number];

export interface CanvasSpec {
  canvasId: string;
  /** 归属语音会话（对外 API / 无会话任务缺省）。 */
  sessionId?: string;
  /** 产出该画布的后台任务（画布事件回流的缺省收件人）。 */
  taskId?: string;
  title: string;
  description?: string;
  template: CanvasTemplateRef;
  /** 模板对应的数据（复用时唯一变化的部分）。 */
  data: unknown;
  /**
   * 数据版本：**只在 show/update_canvas 换数据时递增**——用户操作（lastEvent/state 变更）不动它。
   * 前端沙盒据此判断要不要向 iframe 重发 data（CANVAS.onData）；若把 updatedAt 当版本用，
   * 用户提交的回声会触发模板重置（「游戏结束一闪而过」bug 的根因）。
   */
  dataVersion: number;
  /** 用户操作是否回传后台（false=纯展示）。 */
  interactive: boolean;
  state: CanvasState;
  /** 最近一次用户操作摘要（画布区行内提示 + 回灌可见）。 */
  lastEvent?: { action: string; summary: string; ts: number };
  createdAt: number;
  updatedAt: number;
}

/**
 * 防御性归一（照 card 的 coerceCard 纪律：白名单 + 必备字段，失败回 null 绝不抛错）。
 * 前端另有无 zod 的对照实现 normalizeCanvas（store/canvases.ts），两侧测试钉同一批样本。
 */
export function coerceCanvas(raw: unknown): CanvasSpec | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.canvasId !== 'string' || value.canvasId === '') return null;
  if (typeof value.title !== 'string' || value.title === '') return null;
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') return null;
  if (!CANVAS_STATES.includes(value.state as CanvasState)) return null;
  const template = canvasTemplateRefSchema.safeParse(value.template);
  if (!template.success) return null;
  // 旧载荷缺 dataVersion：补 0（浅拷贝不改原对象）
  if (typeof value.dataVersion !== 'number') return { ...value, dataVersion: 0 } as unknown as CanvasSpec;
  return value as unknown as CanvasSpec;
}

// ─── 收藏模板 ─────────────────────────────────────────────────

export interface CanvasTemplateRecord {
  id: string;
  name: string;
  source: CanvasTemplateSource;
  /** 收藏时的数据快照——给后台模型当 schema 提示（复用时照此形状填新数据）。 */
  dataExample: unknown;
  usageCount: number;
  createdAt: number;
  updatedAt: number;
}

/** 官方内置模板的 id 前缀（判官方 Tag / 一键恢复的覆盖范围；用户模板绝不以此开头）。 */
export const OFFICIAL_CANVAS_TEMPLATE_PREFIX = 'tpl_official_';

export function isOfficialCanvasTemplate(id: string): boolean {
  return id.startsWith(OFFICIAL_CANVAS_TEMPLATE_PREFIX);
}

// ─── 用户操作上行（REST POST /canvas/:id/event 的 body） ──────

export const canvasUserEventSchema = z.object({
  /** 语义动作名（select/submit/action/error/…；沙盒 CANVAS.emit 的第一参）。 */
  action: z.string().min(1).max(64),
  payload: z.unknown().optional(),
  /** 该操作是否为「最终提交」（画布置为 submitted，选择类预设提交时置 true）。 */
  final: z.boolean().optional(),
  ts: z.number().optional(),
});
export type CanvasUserEvent = z.infer<typeof canvasUserEventSchema>;

/** 上行处理结果（accepted=实例已记录；forwarded=已进归属任务 mailbox）。 */
export interface CanvasEventOutcome {
  accepted: boolean;
  forwarded: boolean;
  reason?: string;
}

// ─── 中心事件（/ws 'canvas.event' 的 data） ───────────────────

export type CanvasCenterEvent =
  | { type: 'shown'; canvas: CanvasSpec }
  | { type: 'updated'; canvas: CanvasSpec }
  | { type: 'removed'; canvasId: string; sessionId?: string }
  | { type: 'template.saved'; template: CanvasTemplateRecord }
  | { type: 'template.removed'; templateId: string };

/** 手建/编辑模板的写入契约（管理页「画布模板库」用；dataExample 以键存在与否表达「是否更新」）。 */
export const canvasTemplateCreateSchema = z.object({
  name: z.string().min(1).max(60),
  source: canvasTemplateSourceSchema,
  dataExample: z.unknown().optional(),
});
export const canvasTemplateUpdateSchema = z.object({
  name: z.string().min(1).max(60).optional(),
  source: canvasTemplateSourceSchema.optional(),
  dataExample: z.unknown().optional(),
});

/** admin-server 面向 canvas 中心的网关（由 core 实现并注入）。 */
export interface CanvasGateway {
  /** 会话画布列表（创建序；sessionId 缺省=全部在存实例）。 */
  list(sessionId?: string): CanvasSpec[];
  templates(): CanvasTemplateRecord[];
  /** 用户操作上行（body 原样进来，网关内 canvasUserEventSchema 校验；未知画布 accepted=false）。 */
  event(canvasId: string, event: unknown): CanvasEventOutcome;
  /** 收藏画布为模板（画布本就来自收藏模板时返回既有记录）；未知画布抛 AdminValidationError。 */
  favorite(canvasId: string, name?: string): CanvasTemplateRecord;
  /** 手建模板（管理页；校验失败抛 AdminValidationError）。 */
  createTemplate(input: unknown): CanvasTemplateRecord;
  /** 编辑模板（名字/渲染源/数据示例任意子集；不存在回 undefined）。 */
  updateTemplate(templateId: string, patch: unknown): CanvasTemplateRecord | undefined;
  removeTemplate(templateId: string): boolean;
  /** 一键恢复官方模板：被删的补回来、被改的覆盖回官方版（usage_count 保留）。返回恢复后的官方模板。 */
  restoreOfficialTemplates(): CanvasTemplateRecord[];
  /** 调试直入（POST /canvas/debug-show：不起 brain 也能压画布走全链路）。 */
  show(input: unknown): CanvasSpec;
  subscribe(listener: (event: CanvasCenterEvent) => void): () => void;
}

/** 总线 topic：canvas 中心发布 shown/updated/…（body_ref=canvasId，session_id=归属会话）。 */
export const BUS_TOPIC_CANVAS = 'canvas';
