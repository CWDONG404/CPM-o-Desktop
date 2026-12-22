/**
 * BrainToolExecutor —— 大脑 ReAct 工具执行面（architecture.md §9.5：
 * "brain 的 ReAct 工具执行接到执行器上"）。
 *
 * - 工具定义用协议层 ToolDefinition（OpenAI function-calling 形状，同 system.tools 模式），
 *   随每轮 chat 请求暴露给 LLM；
 * - shell：经 Executor local 驱动（策略检查），口播结论截断 ≤2048B（红线 §14.4），
 *   完整输出落 executor_runs 审计 + memory_l2 工件（kind='artifact'，卡片可引用）；
 * - run_agent：经 agent-runner 跑三方 CLI 子智能体（后台内部结果上限 8KB，见 BrainTool.maxResultBytes）；
 * - 未知工具 / 参数错误 / 工具异常一律折叠为可回填消息，不打断 ReAct 循环。
 */
import type { Context } from 'cordis';
import { z } from 'zod';
import {
  TOOL_RESULT_MAX_BYTES,
  type BrainToolAvailability,
  type BrainToolInfo,
  type BrainToolSource,
  type CardSpecLike,
  type SessionRuntimeContext,
  type ToolDefinition,
  runtimeContextPrompt,
} from '@cpmo/protocol';
import { truncateUtf8 } from '../../services/executor';
import { resolveExecutable } from '../../services/platform-exec';
import { AGENT_SESSION_ID_PATTERN, AGENT_SESSION_ID_RULE } from '../agent-runner/argv-safety';
import { resolveAgentBinary } from '../agent-runner/binaries';
import { BRAIN_TOOLS_NAMESPACE, type BrainToolGateDecision } from './tool-config';
import type { LlmAudio, LlmImage } from './llm-media';

/** 三层开关（tool-registry 的 namespace 'tools'，键 switchOverrides）：后台层 background=false 时工具从 ReAct 剔除。 */
export const TOOL_LAYER_NAMESPACE = 'tools';
export const TOOL_LAYER_SWITCH_KEY = 'switchOverrides';

/**
 * 「需不需要授权」的预览 scope（user-prompt.shouldConfirm 的第二参）：永远不会有会话级授权落在它上面
 * （会话级授权按 sessionId / taskId 记），所以答案只取决于当前权限档位 + 高风险前缀——能力页据此标「需授权」、
 * 前台直调据此拒收（直调不经授权卡）。
 */
export const AUTHORIZATION_PREVIEW_SCOPE = '@capabilities:no-session-grant';

/**
 * 开关闸裁决：tool-config 的 BrainToolGateDecision，外加三层开关后台层裁决时工具自身原生开关的现状。
 * 后台层关掉（namespace = TOOL_LAYER_NAMESPACE、switchKey = TOOL_LAYER_SWITCH_KEY）时：可用性与「去配置」指向三层开关，
 * native 照旧描述 brain-tools 逐工具开关（listTools 据此透出 switchKey / enabled；MCP / 热注册工具没有原生开关，缺省）。
 */
export interface BrainToolGateVerdict extends BrainToolGateDecision {
  native?: { switchKey: string; enabled: boolean };
}

/** 逐工具开关闸（brain-tools 配置面 + 三层开关后台层）：返回 undefined = 不受辖（未被关掉的 mcp / 热注册工具）。 */
export type BrainToolGate = (toolName: string) => BrainToolGateVerdict | undefined;

/** 裁决是否来自三层开关后台层。 */
function isLayerVerdict(verdict: BrainToolGateVerdict): boolean {
  return verdict.namespace === TOOL_LAYER_NAMESPACE && verdict.switchKey === TOOL_LAYER_SWITCH_KEY;
}

/** 停用态的人话说明（listTools availability.detail）。 */
function disabledDetail(verdict: BrainToolGateVerdict): string {
  const namespace = verdict.namespace ?? BRAIN_TOOLS_NAMESPACE;
  if (namespace === BRAIN_TOOLS_NAMESPACE) return '已停用（brain-tools 开关）';
  if (isLayerVerdict(verdict)) return `已停用（三层开关 · 后台层：${TOOL_LAYER_NAMESPACE}.${TOOL_LAYER_SWITCH_KEY}）`;
  return `已停用（${namespace}.${verdict.switchKey}）`;
}

/** 是否为 AbortSignal.timeout 抛出的超时错误（DOMException name='TimeoutError'）。 */
export function isTimeoutError(error: unknown): boolean {
  return (
    (typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'TimeoutError') ||
    /aborted due to tim/i.test(String(error))
  );
}

/** 显式收尾状态：done=模型自认任务做完；partial=尽力交付、结论可能还不完整（撞顶或主动部分交付）。 */
export type FinishStatus = 'done' | 'partial';

/**
 * 显式收尾 sentinel（finish 工具产出，见 ./finish-tool）：带它的 BrainToolResult 不走「回填历史续跑」，
 * 而由 index.ts 的工具分发特判它、把任务落到终态（conclusion 作为 task.result）。
 * conclusion 完整保留在此（executor 只截断 spoken，不动本结构）；status 由 finish 工具按入参推导后固定下来。
 */
export interface FinishSentinel {
  /** 模型交付的结论正文（任务收尾时作为 task.result；可直接口播）。 */
  conclusion: string;
  /** 尚未完成 / 存疑的部分（可选；status='partial' 时通常非空）。 */
  unfinished?: string;
  /** 推导后的收尾状态（done / partial）。 */
  status: FinishStatus;
}

export interface BrainToolResult {
  /** 可口播结论（≤2048B，超限已截断）。 */
  spoken: string;
  /** 交给模型看的图片（view_memory_media；挂在这条 tool 消息上，客户端按协议转换）。 */
  images?: LlmImage[];
  /** 交给模型听的音频（同上；只有支持 input_audio 的 OpenAI 兼容模型能用）。 */
  audio?: LlmAudio[];
  /** 工件引用（大结果落 memory_l2，show_card 可引用）。 */
  artifactRef?: string;
  /** 展示卡片（后台搜索命中结构化结果时产出；无则不携带。宽松对象，渲染端再归一化）。 */
  card?: CardSpecLike;
  /**
   * 直接上屏的展示卡片（地图等：结果本身就是给用户看的）。与 card 不同：不挂在过程消息上（过程组收起就看不见），
   * brain 记到任务上，交互桥取走后作为 delegation.card 独立卡片行推到屏幕（O5 / GPT-Live 同一条路）。
   */
  screenCard?: CardSpecLike;
  /** 本工具登记的内容块编号（大段代码/文件编辑/长文 → 展示卡；无则不携带）。 */
  contentBlockId?: string;
  /** 完整输出（不回填给模型；内容块自动登记用——spoken 可能已被截断）。 */
  fullText?: string;
  /** run_agent 开出的 CLI 会话与它的工作目录（绝对路径）：按 session_id 续接时 brain 据此让 cwd 与首次运行一致。 */
  agentSession?: { sessionId: string; workdirAbs: string };
  /**
   * 显式收尾 sentinel（finish 工具）：非空表示模型主动交了结论。index.ts 工具分发特判它收尾（走 done），
   * 而不是把结果回填历史继续下一轮。缺省（undefined）= 普通工具结果，照常回填续跑。
   */
  finish?: FinishSentinel;
}

export interface BrainToolContext {
  /** 归属委派任务 ID（工作区/审计/工件按此归档）。 */
  taskId: string;
  sessionId?: string;
  /** 任务级记忆命名空间（对外 API memoryNamespace 请求项）：记忆读写工具与检索按此域，缺省走 memory.namespace 配置。 */
  memoryNamespace?: string;
  /** 调用所在工具面；缺省为后台 ReAct。 */
  surface?: 'frontend' | 'background' | 'skill';
  /** 浏览器会话的时区/语言等上下文，供时间计算与子智能体提示词使用。 */
  runtime?: SessionRuntimeContext;
  /**
   * 取消信号（打断中止线）：后台 ReAct 传任务的取消闸（cancel / 总超时 / 销毁时触发），
   * 前台直调传该次 tool_call 的闸（模型 abort / 会话结束时触发）。网络与子进程类工具必须响应它；
   * 触发后工具结果一律作废（调用方先查状态再写副作用）。缺省=不可取消（旧调用方兼容）。
   */
  signal?: AbortSignal;
  /** 本次工具调用的 tool_call id（后台 ReAct 填；run_agent 据此把子智能体运行与父任务消息流里的 tool_call 对上）。 */
  toolCallId?: string;
  /** 调用发生在任务的第几轮（后台 ReAct 填 task.rounds）。 */
  iteration?: number;
  /** 任务是子任务（run_subtask）时的父任务 id。 */
  parentTaskId?: string;
}

/** 工具执行是否因取消信号被打断（信号已触发即算，与具体报错形状无关）。 */
export function isCancelledBySignal(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export interface BrainTool {
  definition: ToolDefinition;
  /**
   * 可用性探测（工具管理页「任务模型工具」区块元数据；缺省视为可用）。
   * 按次现取（密钥/依赖热生效），只做廉价同步检查，绝不发网络请求。
   */
  availability?(): BrainToolAvailability;
  /**
   * 可用性要起进程自检的工具（calculate：起一次 Python 跑自检题）：在这里异步刷新，availability() 读结果。
   * 体检 / 工具管理页读之前先 await 它（带上限），拿到的就是实测值；缺省 = 不需要。
   */
  refreshAvailability?(): Promise<void>;
  /**
   * 后台工具结果上限（字节；缺省 TOOL_RESULT_MAX_BYTES=2048）。只对后台 ReAct 生效——前台回填 2048B 红线（§14.4）不变。
   */
  maxResultBytes?: number;
  /**
   * 按需装载（deferred）：注册进工具面但**不随每轮 chat 下发定义**——只进 find_tools 的索引；模型用 find_tools 找到后，
   * 该工具在本任务内激活（activateFor），之后几轮才带上它的完整 schema。给工具数多、schema 重的来源（MCP server）用，
   * 让 ReAct 的工具段不随接入的 server 线性膨胀（10-09 事故：13 个 MCP server ≈ 8 万 token，直接撑爆 8k 上下文的任务模型）。
   */
  deferred?: boolean;
  /** MCP 来源元数据（mcp 插件注册时记下：server 名原文 + server 侧原始工具名；listTools 透出 mcpServer / mcpTool）。 */
  mcp?: { server: string; tool: string };
  execute(args: Record<string, unknown>, context: BrainToolContext): Promise<BrainToolResult>;
}

/**
 * 可执行文件是否可达：含路径分隔符按路径直查，否则扫 PATH（run_agent 可用性探测用）。
 * Windows 按 PATHEXT 补扩展名（`npx` 认 `npx.cmd`），见 services/platform-exec。
 */
export function binaryInPath(bin: string, platform: NodeJS.Platform = process.platform): boolean {
  return resolveExecutable(bin, { platform }) !== undefined;
}

export class BrainToolExecutor {
  private readonly tools = new Map<string, BrainTool>();
  /** 工具来源（listTools 元数据）：brain 内建注册传 'builtin'、mcp 插件传 'mcp'，缺省按热注册 'dynamic'。 */
  private readonly sources = new Map<string, BrainToolSource>();
  /** 逐工具开关闸（brain 装配时注入 BrainToolSettings.gate；缺省无闸=全放行）。 */
  private gate: BrainToolGate | undefined;
  private descriptionResolver: ((name: string, fallback: string) => string) | undefined;
  /** 授权需求探针（brain 装配时注入：user-prompt.shouldConfirm(name, AUTHORIZATION_PREVIEW_SCOPE)；缺省 = 不知道）。 */
  private authorizationProbe: ((name: string) => boolean | undefined) | undefined;
  /** 按需装载工具的激活表：taskId → 已被 find_tools 找到、本任务内要随 chat 下发完整定义的工具名。 */
  private readonly activated = new Map<string, Set<string>>();

  register(tool: BrainTool, source: BrainToolSource = 'dynamic'): void {
    this.tools.set(tool.definition.function.name, tool);
    this.sources.set(tool.definition.function.name, source);
  }

  /** 该工具是否按需装载（注册时标 deferred；未注册回 false）。 */
  isDeferred(name: string): boolean {
    return this.tools.get(name)?.deferred === true;
  }

  /** 在某任务内激活一批按需工具（find_tools 命中后调；未注册 / 非 deferred 的名字忽略）。返回实际激活的名字。 */
  activateFor(taskId: string, names: readonly string[]): string[] {
    const set = this.activated.get(taskId) ?? new Set<string>();
    const hit: string[] = [];
    for (const name of names) {
      if (!this.isDeferred(name)) continue;
      set.add(name);
      hit.push(name);
    }
    if (set.size > 0) this.activated.set(taskId, set);
    return hit;
  }

  /** 任务终态：清掉它的激活表（下一个任务从干净的工具段开始）。 */
  releaseTask(taskId: string): void {
    this.activated.delete(taskId);
  }

  /** 某任务当前激活的按需工具名（快照）。 */
  activatedFor(taskId: string): string[] {
    return [...(this.activated.get(taskId) ?? [])];
  }

  /**
   * 按需工具索引（find_tools 搜索面与工具管理页数据源）：开关放行的 deferred 工具，各一行 name + 短描述。
   * 描述截到 limitChars（索引是给模型「认路」用的，不是完整 schema）。
   */
  deferredIndex(limitChars = 120): Array<{ name: string; description: string }> {
    return this.indexWhere((tool) => tool.deferred === true, limitChars);
  }

  /**
   * 常驻工具索引（开关放行、非按需装载的工具，各一行 name + 短描述）：find_tools 用它提示「要找的工具已在列表里，直接调用」
   * ——模型以为某能力要先检索（10-12：后台搜「地图 路线 导航」），其实常驻工具就有。
   */
  residentIndex(limitChars = 120): Array<{ name: string; description: string }> {
    return this.indexWhere((tool) => tool.deferred !== true, limitChars);
  }

  /** 开关放行且满足条件的工具 → name + 截到 limitChars 的单行描述。 */
  private indexWhere(predicate: (tool: BrainTool) => boolean, limitChars: number): Array<{ name: string; description: string }> {
    return [...this.tools.values()]
      .filter((tool) => predicate(tool) && this.gate?.(tool.definition.function.name)?.enabled !== false)
      .map((tool) => {
        const description = (this.effectiveDefinition(tool).function.description ?? '').replace(/\s+/g, ' ').trim();
        const chars = Array.from(description);
        return {
          name: tool.definition.function.name,
          description: chars.length <= limitChars ? description : `${chars.slice(0, limitChars - 1).join('')}…`,
        };
      });
  }

  /** 一条工具定义下发给模型时大约占多少字符（schema JSON 长度；listTools 元数据与体检用）。 */
  definitionChars(name: string): number {
    const tool = this.tools.get(name);
    return tool === undefined ? 0 : JSON.stringify(this.effectiveDefinition(tool)).length;
  }

  /** 该名字的工具是否已注册（并行规划用：未知工具一律串行）。 */
  has(name: string): boolean {
    return this.tools.has(name);
  }

  /** 注销工具（MCP server 下线/停用时收回其工具面；未注册返回 false）。 */
  unregister(name: string): boolean {
    this.sources.delete(name);
    return this.tools.delete(name);
  }

  /** 装上逐工具开关闸（brain-tools 配置面；definitions/listTools/execute 按次现取热生效）。 */
  setGate(gate: BrainToolGate): void {
    this.gate = gate;
  }

  setDescriptionResolver(resolver: (name: string, fallback: string) => string): void {
    this.descriptionResolver = resolver;
  }

  /** 装上授权需求探针（listTools 的 needsAuthorization、前台直调校验共用）。 */
  setAuthorizationProbe(probe: (name: string) => boolean | undefined): void {
    this.authorizationProbe = probe;
  }

  /**
   * 当前权限档位下（无会话级授权时）调用该工具前是否要先弹授权卡；授权门（user-prompt）缺席 = undefined。
   * 只看名字（档位 + 高风险前缀），未注册的名字也能问。
   */
  needsAuthorization(name: string): boolean | undefined {
    return this.authorizationProbe?.(name);
  }

  private effectiveDefinition(tool: BrainTool): ToolDefinition {
    const fallback = tool.definition.function.description ?? '';
    const description = this.descriptionResolver?.(tool.definition.function.name, fallback) ?? fallback;
    return { ...tool.definition, function: { ...tool.definition.function, description } };
  }

  /**
   * 暴露给 LLM 的工具定义（随 chat 请求下发）。
   * brain-tools 开关关掉的工具**整个剔除**（省 token、模型不会误调）；
   * 热生效 = 下一轮 LLM 请求取新值（每轮现算）。
   */
  definitions(taskId?: string): ToolDefinition[] {
    const active = taskId !== undefined ? this.activated.get(taskId) : undefined;
    return [...this.tools.values()]
      .filter((tool) => this.gate?.(tool.definition.function.name)?.enabled !== false)
      // 按需装载的工具：只有本任务用 find_tools 找到过才带完整定义（否则只在 find_tools 的索引里）
      .filter((tool) => tool.deferred !== true || active?.has(tool.definition.function.name) === true)
      .map((tool) => this.effectiveDefinition(tool));
  }

  /**
   * 按名取一条工具的有效定义（description 覆盖已套用）：评测 / 运行档位的 frontendTools 据此把 brain 工具搬到前台工具面。
   * 开关闸关掉的工具视为不存在（与 definitions() 同口径）；deferred 不影响——前台直调不走 find_tools 激活。
   */
  definitionOf(name: string): ToolDefinition | undefined {
    const tool = this.tools.get(name);
    if (tool === undefined || this.gate?.(name)?.enabled === false) return undefined;
    return this.effectiveDefinition(tool);
  }

  /** 让需要异步自检的工具刷新一次可用性（见 BrainTool.refreshAvailability）；单个失败不影响其它，永不 reject。 */
  async refreshAvailability(): Promise<void> {
    await Promise.all(
      [...this.tools.values()].map(async (tool) => {
        try {
          await tool.refreshAvailability?.();
        } catch {
          // 自检失败由该工具的 availability() 自己如实报
        }
      }),
    );
  }

  /**
   * 工具自己报的可用性（不看开关闸；未注册 → undefined）：后台开关关了、前台仍在直调的工具（calculate），体检读它的运行环境用。
   */
  runtimeAvailability(name: string): BrainToolAvailability | undefined {
    const tool = this.tools.get(name);
    if (tool === undefined) return undefined;
    return tool.availability?.() ?? { status: 'ok', detail: '已注册' };
  }

  /**
   * 工具面元数据（GET /api/v1/tools/brain 数据源；可用性按次现取，配置热生效）。
   * switchKey / enabled 只描述 brain-tools 逐工具开关（原生开关）；被三层开关后台层关掉时 availability 指向
   * tools.switchOverrides（不再借 brain-tools 的名义），MCP / 热注册工具照旧不带 switchKey。
   */
  listTools(): BrainToolInfo[] {
    return [...this.tools.values()].map((tool) => {
      const name = tool.definition.function.name;
      const decision = this.gate?.(name);
      const source = this.sources.get(name) ?? 'dynamic';
      // 停用态盖过其余可用性判定（工具已不在 ReAct 列表里，密钥/依赖状态无从谈起）
      const availability: BrainToolAvailability =
        decision !== undefined && !decision.enabled
          ? {
              status: 'disabled',
              detail: disabledDetail(decision),
              config: { namespace: decision.namespace ?? BRAIN_TOOLS_NAMESPACE, key: decision.switchKey },
            }
          : (tool.availability?.() ?? { status: 'ok', detail: '已注册' });
      const native = decision === undefined ? undefined : isLayerVerdict(decision) ? decision.native : decision;
      const needsAuthorization = this.authorizationProbe?.(name);
      const definition = this.effectiveDefinition(tool);
      return {
        name,
        description: definition.function.description ?? '',
        source,
        availability,
        ...(native !== undefined ? { switchKey: native.switchKey, enabled: native.enabled } : {}),
        ...(tool.deferred === true ? { deferred: true } : {}),
        definitionChars: this.definitionChars(name),
        // 模型实际看到的入参 schema（与 definitions() 下发的同一份有效定义）；deferred 工具同样带上（详情抽屉要用）
        ...(definition.function.parameters !== undefined ? { parameters: definition.function.parameters } : {}),
        ...(source === 'mcp' && tool.mcp !== undefined ? { mcpServer: tool.mcp.server, mcpTool: tool.mcp.tool } : {}),
        ...(needsAuthorization !== undefined ? { needsAuthorization } : {}),
      };
    });
  }

  /** 执行一次工具调用：未知工具/坏参数/执行异常均折叠为消息（保持 ReAct 循环不断）。 */
  async execute(name: string, argsRaw: string, context: BrainToolContext): Promise<BrainToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { spoken: `[未知工具] ${name} 未注册，无法执行。` };
    }
    // 开关兜底：剔除后模型看不到该工具，但 in-flight 轮/外部直调仍可能打进来——折叠不执行
    const decision = context.surface === 'frontend' || context.surface === 'skill' ? undefined : this.gate?.(name);
    if (decision !== undefined && !decision.enabled) {
      if (decision.namespace === undefined || decision.namespace === BRAIN_TOOLS_NAMESPACE) {
        return { spoken: `[已停用] ${name} 已被 brain-tools 开关停用（工具管理页可重新启用）。` };
      }
      if (isLayerVerdict(decision)) {
        return { spoken: `[已停用] ${name} 的后台层已关闭（三层开关 ${TOOL_LAYER_NAMESPACE}.${TOOL_LAYER_SWITCH_KEY}，能力页可重新打开）。` };
      }
      return { spoken: `[已停用] ${name} 已停用（设置项 ${decision.namespace}.${decision.switchKey}）。` };
    }
    let args: Record<string, unknown>;
    try {
      args = argsRaw.trim() === '' ? {} : (JSON.parse(argsRaw) as Record<string, unknown>);
    } catch {
      return { spoken: `[参数错误] ${name} 的参数不是合法 JSON。` };
    }
    // 已取消（任务停止 / 前台放弃）：不再起新的工具执行
    if (isCancelledBySignal(context.signal)) return { spoken: `[已取消] ${name} 未执行：任务已停止。` };
    // 按需工具被直接点名（模型从 find_tools 索引里记住了名字、没等激活就调）：顺手激活，后续轮带完整定义
    if (tool.deferred === true && context.surface !== 'frontend') this.activateFor(context.taskId, [name]);
    try {
      const result = await tool.execute(args, context);
      const limit = context.surface === 'frontend' ? TOOL_RESULT_MAX_BYTES : (tool.maxResultBytes ?? TOOL_RESULT_MAX_BYTES);
      return { ...result, spoken: truncateUtf8(result.spoken, limit) };
    } catch (error) {
      // 取消信号打断（fetch/子进程 abort）：不报「失败」——结果本就作废，调用方按状态丢弃
      if (isCancelledBySignal(context.signal)) return { spoken: `[已取消] ${name} 已中断：任务已停止。` };
      // 超时错误人话化：注明工具名与旋钮位置（executor.defaultTimeoutMs），可直接口播/回填
      if (isTimeoutError(error)) {
        return { spoken: `[工具超时] ${name} 执行超时——可在「设置 › 权限与安全 › 命令执行」调大默认超时（defaultTimeoutMs），或简化该步骤。` };
      }
      return { spoken: `[工具失败] ${name}：${String(error).slice(0, 200)}` };
    }
  }
}

// ─────────────────────────────────────────────────────────────
// shell 工具（Executor local 驱动）
// ─────────────────────────────────────────────────────────────

const shellArgsSchema = z.object({
  cmd: z.string().min(1),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/**
 * 需要 shell 语法时让模型用哪个解释器（工具描述与参数纠错提示共用）：POSIX 用 bash -c；
 * Windows 没有 bash（Git Bash 不一定装），用系统自带的 PowerShell（参数按标准规则解析，Node 的引号转义对它有效）。
 */
export function shellSyntaxHint(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'cmd="powershell"、args=["-NoProfile","-Command","<整条命令行>"]'
    : 'cmd="bash"、args=["-c","<整条命令行>"]';
}

export function createShellTool(ctx: Context, platform: NodeJS.Platform = process.platform): BrainTool {
  const syntaxHint = shellSyntaxHint(platform);
  return {
    definition: {
      type: 'function',
      function: {
        name: 'shell',
        description:
          '在本机任务工作区执行一条命令（local 驱动，带允许清单/阻断模式策略）。' +
          '返回可口播摘要；完整输出落审计表与工件。cmd 为可执行文件名、参数放 args 数组，不经 shell 解释器——' +
          `重定向 / 管道 / 通配符 / 2>/dev/null 都不生效（整串会被当成可执行文件名）；需要 shell 语法就 ${syntaxHint}。`,
        parameters: {
          type: 'object',
          properties: {
            cmd: { type: 'string', description: '可执行文件（如 ls、node）' },
            args: { type: 'array', items: { type: 'string' }, description: '参数列表' },
            cwd: { type: 'string', description: '工作目录（缺省为任务工作区）' },
          },
          required: ['cmd'],
        },
      },
    },
    availability() {
      return ctx.executor
        ? { status: 'ok', detail: '执行器 local（策略检查后本机执行）' }
        : { status: 'unavailable', detail: '执行器缺席（executor service 未装配）' };
    },
    async execute(rawArgs, context) {
      if (!ctx.executor) {
        return { spoken: '[执行器缺席] executor service 未装配，无法执行 shell。' };
      }
      const parsed = shellArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] shell：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const { cmd, args, cwd, timeoutMs } = parsed.data;
      // 整条命令行塞进 cmd（含空格 / 管道 / 重定向）：spawn 会按「可执行文件名」找它、报 ENOENT——直接指路，省一轮试错
      if (/[\s|><;&*$`]/u.test(cmd.trim())) {
        return {
          spoken: `[参数错误] shell：cmd 必须是单个可执行文件名（收到「${cmd.slice(0, 80)}」）。参数放 args 数组；要用管道 / 重定向 / 通配符就 ${syntaxHint}。`,
        };
      }
      const result = await ctx.executor.run({
        taskId: context.taskId,
        driver: 'local',
        cmd,
        args,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      const fullOutput =
        result.stdout + (result.stderr.length > 0 ? `\n[stderr]\n${result.stderr}` : '');
      // 大结果落工件（memory_l2 kind='artifact'）；完整审计已在 executor_runs
      let artifactRef: string | undefined;
      if (ctx.memory && Buffer.byteLength(fullOutput, 'utf8') > TOOL_RESULT_MAX_BYTES) {
        const item = ctx.memory.l2Append({
          taskId: context.taskId,
          kind: 'artifact',
          title: `shell 输出：${[cmd, ...args].join(' ')}`.slice(0, 80),
          body: fullOutput,
        });
        artifactRef = item.id;
      }
      const status = result.ok
        ? `执行成功（exit=0）`
        : `执行失败（exit=${result.exitCode ?? 'null'}${result.killed !== undefined ? `，${result.killed === 'timeout' ? '超时——可在「设置 › 权限与安全 › 命令执行」调大默认超时（defaultTimeoutMs）' : '被取消'}` : ''}${result.error !== undefined ? `，${result.error}` : ''}）`;
      const spoken = `${status}\n${fullOutput}`.trim();
      return {
        spoken,
        ...(artifactRef !== undefined ? { artifactRef } : {}),
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────
// run_agent 工具（agent-runner）
// ─────────────────────────────────────────────────────────────

const runAgentArgsSchema = z.object({
  task: z.string().min(1),
  profile: z.string().min(1).max(128).optional(),
  // 工作区内相对子目录（agent-runner 再逐段校验符号链接 / 越界）；控制字符一律不收
  workdir: z.string().max(512).regex(/^[^\u0000-\u001f\u007f]*$/, 'workdir 不能含控制字符').optional(),
  // 会进各家 CLI 的 argv：严格白名单（不得以 - 开头），agent-runner 侧再校验一次
  resume_session_id: z.string().regex(AGENT_SESSION_ID_PATTERN, `resume_session_id ${AGENT_SESSION_ID_RULE}`).optional(),
});

/** run_agent 回给大脑的结果上限（后台内部；与 agent-runner/report.ts 同值）。 */
const RUN_AGENT_MAX_RESULT_BYTES = 8_192;

export function createRunAgentTool(ctx: Context): BrainTool {
  return {
    // 描述与 profile 取值按已启用档位动态生成（每轮 definitions() 现取，档位开关热生效）
    get definition(): ToolDefinition {
      const runner = ctx.agentRunner;
      const enabled = runner !== undefined && runner.enabled ? runner.profiles().filter((profile) => profile.enabled).map((profile) => profile.name) : [];
      return {
        type: 'function',
        function: {
          name: 'run_agent',
          description: runner?.toolDescription() ?? '派发一个三方 CLI 子智能体在任务工作区完成多步重活（agent-runner 插件未装配时不可用）。',
          parameters: {
            type: 'object',
            properties: {
              task: { type: 'string', description: '自包含的任务描述：目标、输入、交付物、约束（子智能体看不到你的对话上下文）' },
              profile: {
                type: 'string',
                description: `子智能体档位（缺省用默认档 ${runner?.config.defaultProfile ?? 'claude'}）`,
                ...(enabled.length > 0 ? { enum: enabled } : {}),
              },
              workdir: { type: 'string', description: '任务工作区内的相对子目录（自动创建）；并行跑多个子智能体时各用各的，续接会话时沿用上次的' },
              resume_session_id: {
                type: 'string',
                pattern: AGENT_SESSION_ID_PATTERN.source,
                maxLength: 128,
                description: '续接上一次运行返回的 session_id（同一档位、同一 workdir；原样照抄，只含字母数字与 _ . : -）',
              },
            },
            required: ['task'],
          },
        },
      };
    },
    maxResultBytes: RUN_AGENT_MAX_RESULT_BYTES,
    availability() {
      const runner = ctx.agentRunner;
      if (!runner) return { status: 'unavailable', detail: 'agent-runner 插件未装配' };
      if (!runner.enabled) return { status: 'disabled', detail: '子 Agent 已停用（agent-runner.enabled=false）', config: { namespace: 'agent-runner', key: 'enabled' } };
      const enabled = runner.profiles().filter((profile) => profile.enabled);
      if (enabled.length === 0) {
        return { status: 'unavailable', detail: '没有启用的子 Agent 档位——「能力」页 › 子智能体 开启一个', config: { namespace: 'agent-runner', key: 'profiles' } };
      }
      const found = enabled.filter((profile) => binaryInPath(profile.binPath) || resolveAgentBinary(profile.binPath) !== undefined);
      if (found.length === 0) {
        return {
          status: 'unavailable',
          detail: `已启用档位的 CLI 都不在 PATH（${enabled.map((profile) => profile.binPath).join('、')}）——安装或改 binPath`,
          config: { namespace: 'agent-runner', key: 'profiles' },
        };
      }
      return { status: 'ok', detail: `可用档位：${found.map((profile) => `${profile.name}（${profile.effectiveMode}）`).join('、')}` };
    },
    async execute(rawArgs, context) {
      if (!ctx.agentRunner) {
        return { spoken: '[agent-runner 缺席] 插件未装配，无法派发 agent。' };
      }
      const parsed = runAgentArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] run_agent：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }
      const task = context.runtime
        ? `${runtimeContextPrompt(context.runtime)}\n\n${parsed.data.task}`
        : parsed.data.task;
      // 任务的取消闸（BrainToolContext.signal）：任务被停止 / 总超时 / 销毁时一并结束子智能体
      const signal = context.signal;
      // 委派上下文：第几轮、哪次 tool_call、父任务（界面据此说「第 N 轮委派」并把运行与 tool_call 行对上）
      const origin = {
        ...(context.iteration !== undefined ? { iteration: context.iteration } : {}),
        ...(context.toolCallId !== undefined ? { toolCallId: context.toolCallId } : {}),
        ...(context.parentTaskId !== undefined ? { parentTaskId: context.parentTaskId } : {}),
      };
      const result = await ctx.agentRunner.run(task, parsed.data.profile, {
        taskId: context.taskId,
        ...(context.sessionId !== undefined ? { sessionId: context.sessionId } : {}),
        ...(parsed.data.workdir !== undefined ? { workdir: parsed.data.workdir } : {}),
        ...(parsed.data.resume_session_id !== undefined ? { resumeSessionId: parsed.data.resume_session_id } : {}),
        ...(signal !== undefined ? { signal } : {}),
        ...(Object.keys(origin).length > 0 ? { origin } : {}),
        // 列表 / 详情 / 入库用不带运行时上下文的原文
        displayTask: parsed.data.task,
      });
      return {
        spoken: ctx.agentRunner.formatForBrain(result),
        ...(result.resultText !== undefined && result.resultText !== '' ? { fullText: result.resultText } : {}),
        ...(result.sessionId !== undefined && result.workdirAbs !== undefined ? { agentSession: { sessionId: result.sessionId, workdirAbs: result.workdirAbs } } : {}),
      };
    },
  };
}

// ─────────────────────────────────────────────────────────────
// front_dynamic_tool（已审核动态工具 → 前台工具面）
// ─────────────────────────────────────────────────────────────

const frontDynamicToolArgsSchema = z.object({
  action: z.enum(['list', 'publish', 'unpublish']),
  name: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
});

export function createFrontDynamicTool(ctx: Context): BrainTool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'front_dynamic_tool',
        description:
          '管理动态工具的前台投影。先把工具代码与 manifest 写入 tools/dynamic/<name>/；' +
          'list 可扫描并查看状态，publish 将已审核且 active 的工具开放给 MiniCPM-o 5.5，unpublish 仅关闭前台。' +
          '不绕过人工审核；tool-registry.autoApprove=true 时扫描可自动审核。若 MiniCPM-o 5.5 开启会话内更新能力，发布/收回会实时同步当前前台会话。',
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['list', 'publish', 'unpublish'],
              description: 'list=扫描并列出；publish=开放给前台；unpublish=从前台收回。',
            },
            name: {
              type: 'string',
              description: '动态工具 manifest.name；publish/unpublish 必填。',
            },
          },
          required: ['action'],
        },
      },
    },
    availability() {
      return ctx.toolRegistry
        ? { status: 'ok', detail: 'tool-registry 已装配（当前会话是否实时同步取决于 MiniCPM-o 5.5 扩展开关）' }
        : { status: 'unavailable', detail: 'tool-registry 插件未装配' };
    },
    async execute(rawArgs) {
      if (!ctx.toolRegistry) {
        return { spoken: '[tool-registry 缺席] 无法扫描或发布前台动态工具。' };
      }
      const parsed = frontDynamicToolArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return { spoken: `[参数错误] front_dynamic_tool：${parsed.error.issues[0]?.message ?? '参数不合法'}` };
      }

      const registry = ctx.toolRegistry;
      const tools = registry.scan();
      if (parsed.data.action === 'list') {
        if (tools.length === 0) {
          const invalidCount = registry.listInvalid().length;
          return {
            spoken:
              invalidCount > 0
                ? `没有可注册的动态工具；另有 ${invalidCount} 个 manifest 无效，请先修复。`
                : '没有动态工具。请先把 manifest.json 与入口文件写入 tools/dynamic/<name>/。',
          };
        }
        return {
          spoken: tools
            .map((tool) => {
              const switches = registry.getSwitches(tool.manifest.name);
              return `${tool.manifest.name}: status=${tool.status}, frontend=${switches.frontend ? 'on' : 'off'}, risk=${tool.manifest.risk}`;
            })
            .join('\n'),
        };
      }

      const name = parsed.data.name;
      if (name === undefined) {
        return { spoken: `[参数错误] front_dynamic_tool：${parsed.data.action} 必须提供 name。` };
      }
      const tool = registry.get(name);
      if (tool === undefined) {
        return { spoken: `[未找到] 动态工具 ${name} 不在注册表；请确认文件已写入 tools/dynamic/${name}/。` };
      }

      const current = registry.getSwitches(name);
      if (parsed.data.action === 'unpublish') {
        registry.setSwitches(name, {
          frontend: false,
          background: current.background,
          skill: current.skill,
        });
        return { spoken: `已关闭 ${name} 的前台投影；支持会话内更新的当前会话会同步收回，后续新会话也不再加载。` };
      }

      if (tool.status === 'pending') {
        return {
          spoken:
            `[待审核] ${name} 的 manifest 已通过格式校验，但尚未批准。` +
            '请在工具管理页审核，或显式开启 tool-registry.autoApprove 后重试。',
        };
      }
      if (tool.status === 'disabled') {
        return { spoken: `[已停用] ${name} 曾被拒绝或停用，front_dynamic_tool 不会绕过该决定。` };
      }
      if (tool.status !== 'active') {
        return { spoken: `[未激活] ${name} 当前状态 ${tool.status}，尚不能投影到前台。` };
      }

      registry.setSwitches(name, {
        frontend: true,
        background: current.background,
        skill: current.skill,
      });
      return {
        spoken: current.frontend
          ? `${name} 已在前台工具面；支持会话内更新的当前会话与后续新会话都会加载。`
          : `已将 ${name} 发布到前台工具面；支持会话内更新的当前会话会实时同步，其他会话下次新建时加载。`,
      };
    },
  };
}
