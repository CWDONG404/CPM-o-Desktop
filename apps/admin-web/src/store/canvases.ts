/**
 * 画布 store —— 与 core canvas 中心同步：
 * - 管理 WS `/ws` `canvas.event`（shown/updated/removed/template.*，任意页面可收）；
 * - 挂载/重连 GET /canvas + GET /canvas/templates 拉存量（刷新恢复由此获得）；
 * - 用户操作上行 POST /canvas/:id/event；收藏/改名/删除走 REST。
 *
 * normalizeCanvas 是协议层 coerceCanvas 的无 zod 对照实现（前端不引 zod，同 store/cards.ts 纪律），
 * 两侧口径由 test/canvas-normalize.test.ts 与 core 的 canvas-center.test.ts 钉同批样本。
 */
import { create } from 'zustand';
import type { CanvasCenterEvent, CanvasSpec, CanvasTemplateRecord, CanvasUserEvent } from '@cpmo/protocol';
import { apiDelete, apiGet, apiPost, apiPut } from '../api/http';

export type { CanvasSpec, CanvasTemplateRecord };

/** 官方内置模板 id 前缀（镜像协议层 OFFICIAL_CANVAS_TEMPLATE_PREFIX——前端不值引 protocol，防 zod 进包）。 */
export const OFFICIAL_TEMPLATE_PREFIX = 'tpl_official_';

export function isOfficialTemplate(record: Pick<CanvasTemplateRecord, 'id'>): boolean {
  return record.id.startsWith(OFFICIAL_TEMPLATE_PREFIX);
}

const CANVAS_STATES = ['active', 'submitted', 'archived'] as const;
const CANVAS_PRESETS = ['selection', 'bar', 'pie', 'line'] as const;
export type CanvasPresetName = (typeof CANVAS_PRESETS)[number];

/** 渲染源校验（模板引用三态；library 必须带服务端展开的 resolved）。 */
function validTemplate(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false;
  const template = raw as Record<string, unknown>;
  if (template.kind === 'preset') return CANVAS_PRESETS.includes(template.preset as CanvasPresetName);
  if (template.kind === 'custom') {
    const code = template.code as Record<string, unknown> | undefined;
    return code !== undefined && code !== null && typeof code.html === 'string' && code.html !== '';
  }
  if (template.kind === 'library') {
    return typeof template.templateId === 'string' && template.templateId !== '' && validTemplate(template.resolved);
  }
  return false;
}

/** 坏画布不进渲染（协议层 coerceCanvas 的对照实现：白名单 + 必备字段，失败回 null）。 */
export function normalizeCanvas(raw: unknown): CanvasSpec | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.canvasId !== 'string' || value.canvasId === '') return null;
  if (typeof value.title !== 'string' || value.title === '') return null;
  if (typeof value.createdAt !== 'number' || typeof value.updatedAt !== 'number') return null;
  if (!CANVAS_STATES.includes(value.state as (typeof CANVAS_STATES)[number])) return null;
  if (!validTemplate(value.template)) return null;
  // 旧载荷缺 dataVersion：补 0（与协议层 coerceCanvas 同口径）
  if (typeof value.dataVersion !== 'number') return { ...value, dataVersion: 0 } as unknown as CanvasSpec;
  return value as unknown as CanvasSpec;
}

/** 画布的渲染源（library 已展开）：预设名或自定义代码。 */
export function canvasSource(canvas: CanvasSpec): { kind: 'preset'; preset: CanvasPresetName } | { kind: 'custom'; code: { html: string; css?: string; js?: string; height?: number } } {
  const template = canvas.template;
  if (template.kind === 'library') return template.resolved as ReturnType<typeof canvasSource>;
  return template as ReturnType<typeof canvasSource>;
}

export interface CanvasesState {
  /** 在存画布（创建序，跨会话全量；界面按 sessionId 过滤）。 */
  canvases: CanvasSpec[];
  templates: CanvasTemplateRecord[];
  /** 放大查看中的画布（null=关闭）。 */
  openCanvasId: string | null;
  open(canvasId: string | null): void;
  /** 服务端事件（/ws canvas.event）。 */
  apply(event: CanvasCenterEvent): void;
  /** 拉存量（挂载 / WS 重连）。 */
  refresh(): Promise<void>;
  /** 用户操作上行（选择提交/自定义页事件/沙盒报错）。 */
  sendEvent(canvasId: string, event: CanvasUserEvent): Promise<void>;
  favorite(canvasId: string, name?: string): Promise<void>;
  renameTemplate(templateId: string, name: string): Promise<void>;
  /** 手建模板（模板库页「新建」；校验失败按 msg 抛出给表单）。 */
  createTemplate(input: { name: string; source: unknown; dataExample?: unknown }): Promise<CanvasTemplateRecord>;
  /** 编辑模板（名字/渲染源/数据示例任意子集）。 */
  updateTemplate(templateId: string, patch: { name?: string; source?: unknown; dataExample?: unknown }): Promise<CanvasTemplateRecord>;
  removeTemplate(templateId: string): Promise<void>;
  /** 一键恢复官方模板（被删的补回、被改的覆盖）。 */
  restoreOfficialTemplates(): Promise<CanvasTemplateRecord[]>;
}

function upsert(list: CanvasSpec[], canvas: CanvasSpec): CanvasSpec[] {
  const next = list.some((item) => item.canvasId === canvas.canvasId)
    ? list.map((item) => (item.canvasId === canvas.canvasId ? canvas : item))
    : [...list, canvas];
  return next.sort((a, b) => a.createdAt - b.createdAt);
}

export const useCanvases = create<CanvasesState>()((set, get) => ({
  canvases: [],
  templates: [],
  openCanvasId: null,
  open: (canvasId) => set({ openCanvasId: canvasId }),
  apply: (event) => {
    switch (event.type) {
      case 'shown':
      case 'updated': {
        const canvas = normalizeCanvas(event.canvas);
        if (canvas === null) return;
        set((state) => ({ canvases: upsert(state.canvases, canvas) }));
        break;
      }
      case 'removed':
        set((state) => ({
          canvases: state.canvases.filter((item) => item.canvasId !== event.canvasId),
          openCanvasId: state.openCanvasId === event.canvasId ? null : state.openCanvasId,
        }));
        break;
      case 'template.saved':
        set((state) => ({
          templates: [event.template, ...state.templates.filter((item) => item.id !== event.template.id)],
        }));
        break;
      case 'template.removed':
        set((state) => ({ templates: state.templates.filter((item) => item.id !== event.templateId) }));
        break;
    }
  },
  refresh: async () => {
    try {
      const [rawCanvases, templates] = await Promise.all([
        apiGet<unknown[]>('/canvas'),
        apiGet<CanvasTemplateRecord[]>('/canvas/templates'),
      ]);
      const canvases = rawCanvases.map(normalizeCanvas).filter((item): item is CanvasSpec => item !== null);
      set({ canvases, templates });
    } catch {
      // 网关缺席（未随 core 启动）：保持现状
    }
  },
  sendEvent: async (canvasId, event) => {
    // 乐观更新本地 lastEvent/state（服务端 updated 事件随后覆盖同款）
    set((state) => ({
      canvases: state.canvases.map((item) =>
        item.canvasId === canvasId
          ? {
              ...item,
              state: event.final === true ? 'submitted' : item.state,
              lastEvent: { action: event.action, summary: '', ts: event.ts ?? Date.now() },
              updatedAt: Date.now(),
            }
          : item,
      ),
    }));
    try {
      await apiPost(`/canvas/${encodeURIComponent(canvasId)}/event`, event);
    } catch {
      // 画布已被挤出/服务重启：本地状态保留，不打扰
    }
  },
  favorite: async (canvasId, name) => {
    const record = await apiPost<CanvasTemplateRecord>(`/canvas/${encodeURIComponent(canvasId)}/favorite`, name !== undefined ? { name } : {});
    get().apply({ type: 'template.saved', template: record });
  },
  renameTemplate: async (templateId, name) => {
    const record = await apiPut<CanvasTemplateRecord>(`/canvas/templates/${encodeURIComponent(templateId)}`, { name });
    get().apply({ type: 'template.saved', template: record });
  },
  createTemplate: async (input) => {
    const record = await apiPost<CanvasTemplateRecord>('/canvas/templates', input);
    get().apply({ type: 'template.saved', template: record });
    return record;
  },
  updateTemplate: async (templateId, patch) => {
    const record = await apiPut<CanvasTemplateRecord>(`/canvas/templates/${encodeURIComponent(templateId)}`, patch);
    get().apply({ type: 'template.saved', template: record });
    return record;
  },
  removeTemplate: async (templateId) => {
    await apiDelete(`/canvas/templates/${encodeURIComponent(templateId)}`);
    get().apply({ type: 'template.removed', templateId });
  },
  restoreOfficialTemplates: async () => {
    const restored = await apiPost<CanvasTemplateRecord[]>('/canvas/templates/restore-official');
    for (const template of restored) get().apply({ type: 'template.saved', template });
    return restored;
  },
}));

/**
 * 会话画布（严格按会话过滤——历史画布已入库，别的会话的不串场）。没有会话身份 = 没有画布：开新会话的连接阶段、回灌 / 跟随取数中
 * 身份还没到，原先「给全量近况」会把所有历史会话的画布一股脑插进活动流、贴底滚动刷一屏（10-10 反馈「点新会话先刷出很多之前的内容」）。
 * 跨会话浏览在「画布」页（/canvases）与回放页。
 */
export function sessionCanvases(canvases: CanvasSpec[], sessionId?: string): CanvasSpec[] {
  if (sessionId === undefined) return [];
  return canvases.filter((item) => item.sessionId === sessionId);
}

/**
 * 对话页画布的会话归属：活跃会话优先；空闲时用回灌的上一会话 core 号（历史画布随台账可见）；连接中身份未到 → undefined（= 没有画布）。
 * ChatPage 与防闪现回归测试共用这一份。
 */
export function chatCanvasSessionId(view: { status: string; session: { sessionId?: string } | null; hydrated: { coreSessionId?: string } | null }): string | undefined {
  return view.session?.sessionId ?? (view.status === 'idle' ? view.hydrated?.coreSessionId : undefined);
}

// dev 调试口：不建会话也能演练画布（仅 dev 构建暴露，生产 bundle 不含；vitest node 环境无 window）
if (import.meta.env.DEV && typeof window !== 'undefined') {
  (window as unknown as Record<string, unknown>).__cpmCanvases = useCanvases;
}
