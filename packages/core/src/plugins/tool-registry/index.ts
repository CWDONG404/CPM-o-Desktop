/**
 * tool-registry 插件 —— 动态工具热注册闭环（architecture.md §9）。
 *
 * 闭环：fs.watch tools/dynamic/（去抖 500ms）→ manifest.json zod 校验
 * （name/description/paramsSchema/kind:'shell'|'node'/entry/risk）→ 状态机
 * pending → approved → active（配置中心 'tool-registry'.autoApprove 默认 false，
 * 关闭时须人工 approve）→ approved 后注册进大脑工具面（ctx.brain.toolExecutor，
 * 与 ReAct 内置工具同一暴露方式）；前台投影再由 front_dynamic_tool 或管理页打开
 * tools.switchOverrides.<name>.frontend。打开/关闭时向当前活跃 O5 会话推送
 * input.tool_definition，后续新会话仍由 session.init.system.tools 装载：
 * - kind 'shell'：经 Executor local 驱动执行（策略检查/审计/工作区归档），
 *   参数 JSON 作为唯一 argv 传入；
 * - kind 'node'：spawn node <entry.mjs>（cwd = 工具目录），参数 JSON 走 stdin。
 *
 * 文案配置面（§10.5.3）：description 覆盖走 namespace 'tools'（模型可见文案存
 * override，不动代码内默认值）；入参 paramsSchema 为协议契约，只读快照展示。
 *
 * 审核状态持久化（dynamic_tool_reviews 表，迁移 v14）：approve/reject/disable 的
 * 决定落库并绑定 manifest 哈希；重启重扫进 pending 时按同名同哈希恢复
 * （approved → 直达 active，disabled → 保持停用）；manifest 变更后哈希不匹配
 * 则不恢复（内容变了须重审）。sqlite 缺席（精简测试上下文）时静默跳过——
 * 持久化是旁路，绝不反噬状态机。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  TOOL_SWITCHES_DEFAULT,
  toAdminValidationError,
  toolSwitchesSchema,
  type ToolDescriptionEntry,
  type ToolAdminGateway,
  type ToolSwitches,
  type ToolSwitchesEntry,
} from '@cpmo/protocol';
import {
  DYNAMIC_TOOLS_DIR,
  DYNAMIC_TOOL_TIMEOUT_MS,
  TOOL_REGISTRY_DEBOUNCE_MS,
} from '../../constants';
import { ConfigurablePlugin, assertNotFileProvided, defineConfigSpec } from '../../services/configurable';
import type { BrainTool, BrainToolContext, BrainToolResult } from '../brain/tools';
// 类型侧引入以激活 Context 模块增强（ctx.brain / ctx.executor）
import type {} from '../brain';

declare module 'cordis' {
  interface Context {
    toolRegistry: ToolRegistry;
  }
}

// ─── manifest 协议（zod 即契约） ─────────────────────────────

export const dynamicToolManifestSchema = z.object({
  /** 工具名（进大脑工具面的 function name）。 */
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/, '工具名须为小写字母开头的 [a-z0-9_]，≤64 字符'),
  description: z.string().min(1),
  /** 入参 JSON Schema（OpenAI function parameters 形状；协议契约，只读快照）。 */
  paramsSchema: z.record(z.unknown()),
  kind: z.enum(['shell', 'node']),
  /** 入口文件（工具目录内相对路径）。 */
  entry: z
    .string()
    .min(1)
    .refine((value) => !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'), {
      message: 'entry 须为工具目录内相对路径（禁止绝对路径与 ..）',
    }),
  risk: z.enum(['low', 'medium', 'high']),
});

export type DynamicToolManifest = z.infer<typeof dynamicToolManifestSchema>;

/** 状态机：pending →（人工/autoApprove）approved →（注册进大脑工具面）active；可 disabled。 */
export type DynamicToolStatus = 'pending' | 'approved' | 'active' | 'disabled';

export interface RegisteredTool {
  manifest: DynamicToolManifest;
  dir: string;
  status: DynamicToolStatus;
}

export interface InvalidManifest {
  dir: string;
  error: string;
}

/** 动态工具前台投影变化；interaction-bridge 将它转成当前 O5 session 的 input event。 */
export interface FrontendToolProjectionEvent {
  action: 'upsert' | 'remove';
  definition: BrainTool['definition'];
}

const MANIFEST_FILE = 'manifest.json';
/** 动态工具须显式打开前台层；审核通过默认只进入后台/skill。 */
const DYNAMIC_TOOL_SWITCHES_DEFAULT: ToolSwitches = { frontend: false, background: true, skill: true };
const toolDescriptionInputSchema = z.object({ description: z.string().max(4_000) });
/** 三层开关批量写一次最多多少条（能力页整组启停 ≈ 一个 MCP server 的工具数；挡住误传的整张表）。 */
export const TOOL_SWITCHES_BATCH_MAX = 500;
const toolSwitchesBatchSchema = z
  .array(toolSwitchesSchema.extend({ name: z.string().trim().min(1).max(128) }))
  .max(TOOL_SWITCHES_BATCH_MAX);

/** manifest 内容哈希（审核决定绑定对象；字段序由 zod schema 固定，序列化确定）。 */
function manifestHash(manifest: DynamicToolManifest): string {
  return createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
}

export interface ToolRegistryConfig {
  /** 动态工具目录（默认 monorepo 根 tools/dynamic）。 */
  dynamicDir?: string;
  /** 是否启动 fs.watch 热注册（测试可关，手动 scan）。默认 true。 */
  watch?: boolean;
}

// ─── 配置面 ──────────────────────────────────────────────────

/** 热注册行为配置面（namespace 'tool-registry'）。 */
export const toolRegistryConfigSpec = defineConfigSpec({
  namespace: 'tool-registry',
  label: '工具热注册',
  description: 'tools/dynamic 动态工具的审核与装载策略。',
  schema: z.object({
    autoApprove: z.boolean(),
  }),
  defaults: {
    autoApprove: false,
  },
  uiHints: {
    autoApprove: {
      label: '自动审核',
      help: '开启后新扫描到的工具跳过人工审核直接进任务模型工具面（默认关闭：pending 须人工 approve）。',
      tier: 'common',
    },
  },
});

/**
 * 工具文案配置面（§10.5.3：description 等模型可见文案存 override，不动代码内默认值；
 * 函数入参 Schema 为协议契约，只读展示）。
 */
export const toolsConfigSpec = defineConfigSpec({
  namespace: 'tools',
  label: '工具说明',
  description: '按工具名覆盖 description（模型可见文案）与三层开关；函数 Schema 只读。',
  schema: z.object({
    descriptionOverrides: z.record(z.string()),
    /** 三层开关 override（{ 工具名: {frontend, background, skill} }；缺省三层全开）。 */
    switchOverrides: z.record(toolSwitchesSchema),
    functionSchemas: z.record(z.unknown()),
  }),
  defaults: {
    descriptionOverrides: {} as Record<string, string>,
    switchOverrides: {} as Record<string, ToolSwitches>,
    functionSchemas: {} as Record<string, unknown>,
  },
  uiHints: {
    descriptionOverrides: {
      label: 'description 覆盖',
      help: '{ 工具名: 新文案 }，仅覆盖 description，代码内默认值不动。',
      tier: 'common',
    },
    switchOverrides: {
      label: '三层开关覆盖',
      help: '{ 工具名: {frontend, background, skill} }；缺省三层全开。写入走 PUT /api/v1/tools/:name/switches（批量：PUT /api/v1/tools/switches）。',
      tier: 'common',
    },
    functionSchemas: {
      label: '函数 Schema（只读）',
      help: '各工具入参 JSON Schema 快照。',
      tier: 'locked',
      lockReason: '函数入参 Schema 是协议契约（OpenAI function parameters），修改需改代码并回归测试。',
    },
  },
});

// ─── 中心实现 ────────────────────────────────────────────────

export class ToolRegistry extends ConfigurablePlugin<typeof toolsConfigSpec.schema> {
  private readonly tools = new Map<string, RegisteredTool>();
  /** 目录名 → 工具名（重扫时识别改名/删除，停用旧名）。 */
  private readonly dirIndex = new Map<string, string>();
  private readonly invalid = new Map<string, InvalidManifest>();
  private readonly dynamicDir: string;
  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private readonly frontendProjectionListeners = new Set<(event: FrontendToolProjectionEvent) => void>();

  constructor(ctx: Context, config: ToolRegistryConfig = {}) {
    super(ctx, toolsConfigSpec);
    this.dynamicDir = config.dynamicDir ?? DYNAMIC_TOOLS_DIR;
    // 第二配置面（行为开关）走注册器直挂（同 ExecutorService 模式）
    if (!ctx.configRegistry.get(toolRegistryConfigSpec.namespace)) {
      ctx.configRegistry.register(toolRegistryConfigSpec);
    }
    ctx.configCenter.seedDefaults(toolRegistryConfigSpec.namespace, toolRegistryConfigSpec.defaults);
  }

  private get autoApprove(): boolean {
    return this.ctx.configCenter.get(toolRegistryConfigSpec.namespace, 'autoApprove', false);
  }

  /** 应用配置中心的 description 覆盖（只覆盖文案，schema 原样）。 */
  private withOverrides(tool: RegisteredTool): RegisteredTool {
    const override = this.config.descriptionOverrides[tool.manifest.name];
    if (override === undefined) return tool;
    return { ...tool, manifest: { ...tool.manifest, description: override } };
  }

  /** 'tools' namespace 变更热生效：active 工具按新文案重挂大脑工具面。 */
  protected override onConfigChanged(): void {
    for (const tool of this.tools.values()) {
      if (tool.status === 'active') this.registerIntoBrain(tool);
    }
  }

  // ─── 扫描 / watch ───────────────────────────────────────

  /** 全量扫描 tools/dynamic/<name>/manifest.json：zod 校验 → 状态机推进。 */
  scan(): RegisteredTool[] {
    const seenDirs = new Set<string>();
    if (fs.existsSync(this.dynamicDir)) {
      const entries = fs.readdirSync(this.dynamicDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      for (const entry of entries) {
        seenDirs.add(entry.name);
        this.scanOne(entry.name);
      }
    }
    // 目录消失 → 停用其工具（非审核决定：不落库，目录回来后按历史决定恢复）
    for (const [dirName, toolName] of [...this.dirIndex]) {
      if (seenDirs.has(dirName)) continue;
      this.dirIndex.delete(dirName);
      this.disable(toolName, false);
    }
    this.snapshotSchemas();
    return this.list();
  }

  private scanOne(dirName: string): void {
    const dir = path.join(this.dynamicDir, dirName);
    const manifestPath = path.join(dir, MANIFEST_FILE);
    if (!fs.existsSync(manifestPath)) return;
    let manifest: DynamicToolManifest;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const parsed = dynamicToolManifestSchema.safeParse(raw);
      if (!parsed.success) {
        const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
        this.invalid.set(dir, { dir, error: `manifest 校验失败：${detail}` });
        return;
      }
      manifest = parsed.data;
    } catch (error) {
      this.invalid.set(dir, { dir, error: `manifest 不是合法 JSON：${String(error).slice(0, 120)}` });
      return;
    }
    if (!fs.existsSync(path.join(dir, manifest.entry))) {
      this.invalid.set(dir, { dir, error: `entry 不存在：${manifest.entry}` });
      return;
    }
    this.invalid.delete(dir);
    // 目录改名了工具名 → 停用旧名（非审核决定：不落库）
    const previousName = this.dirIndex.get(dirName);
    if (previousName !== undefined && previousName !== manifest.name) this.disable(previousName, false);
    this.dirIndex.set(dirName, manifest.name);

    const existing = this.tools.get(manifest.name);
    if (existing && existing.dir === dir && JSON.stringify(existing.manifest) === JSON.stringify(manifest)) {
      // 无变化：保持现有状态（不打回 pending）；autoApprove 开启后重扫可推进滞留 pending
      if (existing.status === 'pending' && this.autoApprove) this.approve(manifest.name);
      return;
    }
    // 新工具 / manifest 变更：旧 definition 先从当前会话收回，再进 pending 重走状态机。
    if (existing?.status === 'active' && this.getSwitches(manifest.name).frontend) {
      this.emitFrontendProjection({ action: 'remove', definition: this.toDefinition(existing) });
    }
    const tool: RegisteredTool = { manifest, dir, status: 'pending' };
    this.tools.set(manifest.name, tool);
    // 持久化恢复：同名同 manifest 哈希的历史审核决定生效（重启不回 pending）
    const review = this.loadReview(manifest.name);
    if (review !== undefined && review.manifestHash === manifestHash(manifest)) {
      if (review.decision === 'approved') {
        this.approve(manifest.name);
        return;
      }
      // disabled：从未进大脑工具面，直接标停用（无需同名停用桩）
      tool.status = 'disabled';
      return;
    }
    if (this.autoApprove) this.approve(manifest.name);
  }

  /** 启动 fs.watch（去抖 TOOL_REGISTRY_DEBOUNCE_MS 后全量重扫）。 */
  watch(): void {
    if (this.watcher !== null || !fs.existsSync(this.dynamicDir)) return;
    try {
      this.watcher = fs.watch(this.dynamicDir, { recursive: true }, () => this.scheduleRescan());
    } catch (error) {
      this.ctx.logger?.warn?.('tool-registry fs.watch failed: %s', String(error));
      this.watcher = null;
      return;
    }
    this.ctx.on('dispose', () => this.close());
  }

  private scheduleRescan(): void {
    if (this.debounceTimer !== null) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.scan();
    }, TOOL_REGISTRY_DEBOUNCE_MS);
    this.debounceTimer.unref?.();
  }

  close(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.frontendProjectionListeners.clear();
  }

  // ─── 审核决定持久化（dynamic_tool_reviews；旁路纪律：sqlite 缺席/失败静默跳过） ───

  private loadReview(name: string): { decision: 'approved' | 'disabled'; manifestHash: string } | undefined {
    try {
      const row = this.ctx.sqlite?.db
        .prepare('SELECT decision, manifest_hash FROM dynamic_tool_reviews WHERE name = ?')
        .get(name) as { decision: string; manifest_hash: string } | undefined;
      if (!row || (row.decision !== 'approved' && row.decision !== 'disabled')) return undefined;
      return { decision: row.decision, manifestHash: row.manifest_hash };
    } catch {
      return undefined;
    }
  }

  private persistReview(name: string, decision: 'approved' | 'disabled'): void {
    const tool = this.tools.get(name);
    if (!tool) return;
    try {
      this.ctx.sqlite?.db
        .prepare(
          `INSERT INTO dynamic_tool_reviews (name, decision, manifest_hash, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(name) DO UPDATE SET
             decision = excluded.decision, manifest_hash = excluded.manifest_hash, updated_at = excluded.updated_at`,
        )
        .run(name, decision, manifestHash(tool.manifest), Date.now());
    } catch {
      // 旁路纪律：持久化失败只丢本条决定，不反噬状态机
    }
  }

  // ─── 状态机 ─────────────────────────────────────────────

  /** pending → approved；大脑在场则立即挂载 → active。决定落库（重启恢复）。 */
  approve(name: string): boolean {
    const tool = this.tools.get(name);
    if (!tool || tool.status !== 'pending') return false;
    tool.status = 'approved';
    this.activate(tool);
    this.persistReview(name, 'approved');
    return true;
  }

  /** approved → active（注册进大脑工具面；大脑缺席则停留 approved）。 */
  private activate(tool: RegisteredTool): void {
    if (tool.status !== 'approved') return;
    if (!this.ctx.brain) return;
    this.registerIntoBrain(tool);
    tool.status = 'active';
    if (this.getSwitches(tool.manifest.name).frontend) {
      this.emitFrontendProjection({ action: 'upsert', definition: this.toDefinition(tool) });
    }
  }

  /** 停用。persist=false 用于扫描侧的目录消失/改名清理（不是审核决定，不落库）。 */
  disable(name: string, persist = true): boolean {
    const tool = this.tools.get(name);
    if (!tool || tool.status === 'disabled') return false;
    const wasActive = tool.status === 'active';
    const wasFrontend = wasActive && this.getSwitches(name).frontend;
    tool.status = 'disabled';
    // 大脑工具面无卸载口：同名覆盖为停用桩（保持折叠式回填纪律）
    if (wasActive && this.ctx.brain) {
      this.ctx.brain.toolExecutor.register({
        definition: this.toDefinition(tool),
        execute: async () => ({ spoken: `[工具已停用] ${name} 已被停用。` }),
      });
    }
    if (wasFrontend) this.emitFrontendProjection({ action: 'remove', definition: this.toDefinition(tool) });
    if (persist) this.persistReview(name, 'disabled');
    return true;
  }

  /** 热注册审核拒绝：仅 pending 候选可拒（→ disabled，不进大脑工具面）。决定落库。 */
  reject(name: string): boolean {
    const tool = this.tools.get(name);
    if (!tool || tool.status !== 'pending') return false;
    tool.status = 'disabled';
    this.persistReview(name, 'disabled');
    return true;
  }

  // ─── 三层开关（前台/后台/skill；落配置中心 'tools'.switchOverrides） ───

  /** 读三层开关（无 override 时三层全开）。 */
  getSwitches(name: string): ToolSwitchesEntry {
    const fallback = this.tools.has(name) ? DYNAMIC_TOOL_SWITCHES_DEFAULT : TOOL_SWITCHES_DEFAULT;
    return { name, ...(this.config.switchOverrides[name] ?? fallback) };
  }

  /**
   * 写三层开关（override 结构整体回写 → config_history 留痕，热生效走配置订阅）。
   * 配置文件提供了 tools.switchOverrides 时拒写（ConfigValidationError → 400，指路改文件）：文件优先于设置页。
   */
  setSwitches(name: string, switches: ToolSwitches): ToolSwitchesEntry {
    assertNotFileProvided(this.ctx.configCenter, this.configSpec, ['switchOverrides']);
    const previous = this.getSwitches(name);
    const overrides: Record<string, ToolSwitches> = { ...this.config.switchOverrides, [name]: switches };
    this.ctx.configCenter.set(this.configSpec.namespace, 'switchOverrides', overrides);
    const tool = this.tools.get(name);
    if (tool?.status === 'active' && previous.frontend !== switches.frontend) {
      this.emitFrontendProjection({
        action: switches.frontend ? 'upsert' : 'remove',
        definition: this.toDefinition(tool),
      });
    }
    return { name, ...switches };
  }

  /** 批量读三层开关（语义同逐个 getSwitches，按入参顺序）。 */
  listSwitches(names: readonly string[]): ToolSwitchesEntry[] {
    return names.map((name) => this.getSwitches(name));
  }

  /**
   * 批量写三层开关：整组并进 override 一次写入（一条 config_history），同名以后者为准；前台层变了的 active 动态工具
   * 照单个写入的口径向当前会话推投影。配置文件提供了 tools.switchOverrides 时拒写（同 setSwitches）。
   */
  setSwitchesBatch(entries: readonly ToolSwitchesEntry[]): ToolSwitchesEntry[] {
    assertNotFileProvided(this.ctx.configCenter, this.configSpec, ['switchOverrides']);
    const next = new Map<string, ToolSwitches>();
    for (const entry of entries) {
      next.set(entry.name, { frontend: entry.frontend, background: entry.background, skill: entry.skill });
    }
    if (next.size === 0) return [];
    const previous = new Map([...next.keys()].map((name) => [name, this.getSwitches(name)]));
    const overrides: Record<string, ToolSwitches> = { ...this.config.switchOverrides, ...Object.fromEntries(next) };
    this.ctx.configCenter.set(this.configSpec.namespace, 'switchOverrides', overrides);
    for (const [name, switches] of next) {
      const tool = this.tools.get(name);
      if (tool?.status === 'active' && previous.get(name)?.frontend !== switches.frontend) {
        this.emitFrontendProjection({ action: switches.frontend ? 'upsert' : 'remove', definition: this.toDefinition(tool) });
      }
    }
    return [...next].map(([name, switches]) => ({ name, ...switches }));
  }

  getDescription(name: string): ToolDescriptionEntry {
    return { name, descriptionOverride: this.config.descriptionOverrides[name] ?? '' };
  }

  /** 写 description 覆盖（空串清除）；配置文件提供了 tools.descriptionOverrides 时同样拒写。 */
  setDescription(name: string, description: string): ToolDescriptionEntry {
    assertNotFileProvided(this.ctx.configCenter, this.configSpec, ['descriptionOverrides']);
    const descriptionOverrides = { ...this.config.descriptionOverrides };
    const normalized = description.trim();
    if (normalized === '') delete descriptionOverrides[name];
    else descriptionOverrides[name] = normalized;
    this.ctx.configCenter.set(this.configSpec.namespace, 'descriptionOverrides', descriptionOverrides);
    const tool = this.tools.get(name);
    if (tool?.status === 'active' && this.getSwitches(name).frontend) {
      this.emitFrontendProjection({ action: 'upsert', definition: this.toDefinition(tool) });
    }
    return { name, descriptionOverride: normalized };
  }

  /** 订阅当前会话工具投影变化；返回取消订阅函数。 */
  onFrontendProjection(handler: (event: FrontendToolProjectionEvent) => void): () => void {
    this.frontendProjectionListeners.add(handler);
    return () => this.frontendProjectionListeners.delete(handler);
  }

  private emitFrontendProjection(event: FrontendToolProjectionEvent): void {
    for (const listener of this.frontendProjectionListeners) {
      try {
        listener(event);
      } catch {
        // 当前会话通知是旁路；失败不能回滚已经持久化的审核/开关决定。
      }
    }
  }

  get(name: string): RegisteredTool | undefined {
    const tool = this.tools.get(name);
    return tool ? this.withOverrides(tool) : undefined;
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()].map((tool) => this.withOverrides(tool));
  }

  listInvalid(): InvalidManifest[] {
    return [...this.invalid.values()];
  }

  /** 已审核、激活且前台开关打开的动态工具；新会话 init 时投影到 O5。 */
  frontendDefinitions(): BrainTool['definition'][] {
    return [...this.tools.values()]
      .filter((tool) => tool.status === 'active' && this.getSwitches(tool.manifest.name).frontend)
      .map((tool) => this.toDefinition(tool));
  }

  // ─── 大脑工具面挂载与执行 ───────────────────────────────

  private toDefinition(tool: RegisteredTool): BrainTool['definition'] {
    const effective = this.withOverrides(tool);
    return {
      type: 'function',
      function: {
        name: effective.manifest.name,
        description: effective.manifest.description,
        parameters: effective.manifest.paramsSchema,
      },
    };
  }

  private registerIntoBrain(tool: RegisteredTool): void {
    if (!this.ctx.brain) return;
    const registry = this;
    const name = tool.manifest.name;
    this.ctx.brain.toolExecutor.register({
      definition: this.toDefinition(tool),
      execute: (args, context) => registry.execute(name, args, context),
    });
  }

  /** 执行动态工具（shell 经 Executor local 驱动；node 直接 spawn，参数 JSON stdin）。 */
  async execute(name: string, args: Record<string, unknown>, context: BrainToolContext): Promise<BrainToolResult> {
    const tool = this.tools.get(name);
    if (!tool) return { spoken: `[未知工具] 动态工具 ${name} 不在注册表。` };
    if (tool.status !== 'active') return { spoken: `[工具未激活] ${name} 当前状态 ${tool.status}，未进大脑工具面。` };
    const surface = context.surface ?? 'background';
    if (!this.getSwitches(name)[surface]) return { spoken: `[已停用] ${name} 未向 ${surface} 工具面开放。` };
    if (tool.manifest.kind === 'shell') return this.runShell(tool, args, context.taskId);
    return this.runNode(tool, args);
  }

  private async runShell(tool: RegisteredTool, args: Record<string, unknown>, taskId: string): Promise<BrainToolResult> {
    if (!this.ctx.executor) return { spoken: `[执行器缺席] executor service 未装配，无法执行 shell 工具 ${tool.manifest.name}。` };
    const result = await this.ctx.executor.run({
      taskId,
      driver: 'local',
      cmd: path.join(tool.dir, tool.manifest.entry),
      args: [JSON.stringify(args)],
      cwd: tool.dir,
    });
    const output = result.stdout + (result.stderr.length > 0 ? `\n[stderr]\n${result.stderr}` : '');
    if (!result.ok) {
      return { spoken: `[工具失败] ${tool.manifest.name}：exit=${result.exitCode ?? 'null'}${result.error !== undefined ? `，${result.error}` : ''}\n${output}`.trim() };
    }
    return { spoken: output.trim().length > 0 ? output.trim() : '(无输出)' };
  }

  private runNode(tool: RegisteredTool, args: Record<string, unknown>): Promise<BrainToolResult> {
    const name = tool.manifest.name;
    return new Promise((resolve) => {
      // windowsHide：GUI 宿主下（Windows）不弹控制台窗口；其它平台忽略
      const child = spawn(process.execPath, [path.join(tool.dir, tool.manifest.entry)], { cwd: tool.dir, windowsHide: true });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const finish = (result: BrainToolResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ spoken: `[工具失败] ${name}：执行超时（${DYNAMIC_TOOL_TIMEOUT_MS}ms）` });
      }, DYNAMIC_TOOL_TIMEOUT_MS);
      timer.unref?.();
      child.stdout.on('data', (data: Buffer) => (stdout += data.toString('utf8')));
      child.stderr.on('data', (data: Buffer) => (stderr += data.toString('utf8')));
      // 工具可以不读取 stdin 并很快正常退出；此时写参数可能与退出竞态产生 EPIPE。
      // EPIPE 交给 close 事件按真实退出码收口，其他 stdin 错误才视为执行失败。
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') finish({ spoken: `[工具失败] ${name}：${String(error).slice(0, 200)}` });
      });
      child.on('error', (error) => finish({ spoken: `[工具失败] ${name}：${String(error).slice(0, 200)}` }));
      child.on('close', (code) => {
        if (code === 0) {
          finish({ spoken: stdout.trim().length > 0 ? stdout.trim() : '(无输出)' });
        } else {
          finish({ spoken: `[工具失败] ${name}：exit=${code ?? 'null'}\n${stderr.trim()}`.trim() });
        }
      });
      child.stdin.end(JSON.stringify(args));
    });
  }

  /** 把已扫描工具的入参 Schema 快照落到只读配置项（界面只读展示用，代码侧可写）。 */
  snapshotSchemas(): void {
    if (this.tools.size === 0) return;
    const schemas = Object.fromEntries(
      [...this.tools.values()].map((tool) => [tool.manifest.name, tool.manifest.paramsSchema]),
    );
    const namespace = this.configSpec.namespace;
    const current = this.ctx.configCenter.get<Record<string, unknown>>(namespace, 'functionSchemas', {});
    if (JSON.stringify(current) !== JSON.stringify(schemas)) {
      this.ctx.configCenter.set(namespace, 'functionSchemas', schemas);
    }
  }
}

// ─── 管理面写网关（admin-server 注入） ───────────────────────

/** 工具管理网关：三层开关 + 热注册审核（approve/reject）的实现面。 */
export function createToolAdminGateway(registry: ToolRegistry): ToolAdminGateway {
  return {
    getSwitches: (name) => registry.getSwitches(name),
    setSwitches: (name, input) => {
      const parsed = toolSwitchesSchema.safeParse(input);
      if (!parsed.success) throw toAdminValidationError(parsed.error, '工具开关校验失败');
      return registry.setSwitches(name, parsed.data);
    },
    listSwitches: (names) => registry.listSwitches(names),
    setSwitchesBatch: (input) => {
      const parsed = toolSwitchesBatchSchema.safeParse(input);
      if (!parsed.success) throw toAdminValidationError(parsed.error, '工具开关校验失败');
      return registry.setSwitchesBatch(parsed.data);
    },
    getDescription: (name) => registry.getDescription(name),
    setDescription: (name, input) => {
      const parsed = toolDescriptionInputSchema.safeParse(input);
      if (!parsed.success) throw toAdminValidationError(parsed.error, '工具提示词校验失败');
      return registry.setDescription(name, parsed.data.description);
    },
    listDynamic: () =>
      registry.list().map((tool) => ({
        name: tool.manifest.name,
        description: tool.manifest.description,
        kind: tool.manifest.kind,
        risk: tool.manifest.risk,
        entry: tool.manifest.entry,
        status: tool.status,
      })),
    approveDynamic: (name) => {
      if (registry.get(name) === undefined) return 'not_found';
      return registry.approve(name) ? 'ok' : 'invalid_state';
    },
    rejectDynamic: (name) => {
      if (registry.get(name) === undefined) return 'not_found';
      return registry.reject(name) ? 'ok' : 'invalid_state';
    },
  };
}

export const name = 'tool-registry';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  brain: { required: false },
  executor: { required: false },
  /** 审核决定持久化（dynamic_tool_reviews）；缺席时状态机纯内存（旁路纪律）。 */
  sqlite: { required: false },
};

export function apply(ctx: Context, config: ToolRegistryConfig = {}): void {
  const registry = new ToolRegistry(ctx, config);
  registry.scan();
  if (config.watch !== false) registry.watch();
  ctx.provide('toolRegistry', registry);
}
