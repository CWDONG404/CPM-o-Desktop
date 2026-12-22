/**
 * agent → client 请求的映射（纯函数）：
 * - session/request_permission ↔ AgentPermissionAsk / 结果选项（按 option.kind 选，不认 optionId 字面量）；
 * - elicitation/create（表单）↔ 一串 AgentQuestion / 回填 content。
 */
import { collectTargets, collectTargetsFromText, type CollectedTargets } from '../path-safety';
import type { AgentAnswer, AgentPermissionAsk, AgentQuestion } from '../types';
import { mcpIdentity, plainText, stringifyValue, truncate, type RememberedToolCall } from './acp-events';
import { riskOfToolName } from '../tool-risk';
import type {
  AcpCreateElicitationRequest,
  AcpElicitationContentValue,
  AcpElicitationProperty,
  AcpPermissionOption,
  AcpRequestPermissionRequest,
  AcpRequestPermissionResponse,
  AcpToolCallFields,
} from './acp-types';

const PERMISSION_INPUT_MAX_CHARS = 4000;

/** ACP ToolKind → 风险档（workspace-auto 策略据此决定是否打扰用户；拿不准一律 unknown）。 */
export function riskOfToolKind(kind: unknown): AgentPermissionAsk['risk'] {
  switch (kind) {
    case 'read':
    case 'search':
    case 'think':
      return 'read';
    case 'edit':
    case 'delete':
    case 'move':
      return 'write';
    case 'execute':
      return 'exec';
    case 'fetch':
      return 'network';
    default:
      return 'unknown';
  }
}

function contentSummary(toolCall: AcpToolCallFields): string | undefined {
  const parts: string[] = [];
  for (const item of toolCall.content ?? []) {
    const block = item.content;
    if (item.type === 'content' && block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (item.type === 'diff' && typeof item.path === 'string') parts.push(`diff ${item.path}`);
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

/**
 * 越界判定用的目标路径：从**截断前**的原始对象收集（rawInput + locations + diff 的 path）。rawInput 是字符串时按 JSON 试解析，
 * 解析不了就标记「没收全」（写类请求随后按需问用户）。
 */
export function permissionTargets(tc: AcpToolCallFields): CollectedTargets {
  const structured = collectTargets({ locations: tc.locations ?? [], content: tc.content ?? [], ...(typeof tc.rawInput === 'string' ? {} : { rawInput: tc.rawInput }) });
  if (typeof tc.rawInput !== 'string') return structured;
  const fromText = collectTargetsFromText(tc.rawInput);
  return { paths: [...structured.paths, ...fromText.paths], complete: structured.complete && fromText.complete };
}

/**
 * 审批请求 → AgentPermissionAsk。toolCall 只带 toolCallId（dsh / codex-acp 关联请求）时用之前 tool_call 记下的信息补全；
 * kind 缺省或为 other 时按工具名（整串命中已知工具）兜底判风险，其余 unknown。
 */
export function toPermissionAsk(req: AcpRequestPermissionRequest, remembered?: RememberedToolCall): AgentPermissionAsk {
  const tc = req.toolCall ?? {};
  const title = plainText(tc.title) || remembered?.title;
  const name = plainText(tc.name) || remembered?.name;
  const kind = plainText(tc.kind) || remembered?.kind;
  const tool = name || title || kind || 'unknown';
  const summary = contentSummary(tc);
  const input =
    stringifyValue(tc.rawInput) ??
    (summary === undefined && remembered?.input !== undefined
      ? remembered.input
      : JSON.stringify({ ...(title ? { title } : {}), ...(summary ? { content: summary } : {}) }));
  const own = permissionTargets(tc);
  const targets = remembered === undefined ? own : { paths: [...new Set([...own.paths, ...remembered.targets.paths])], complete: own.complete && remembered.targets.complete };
  let risk = riskOfToolKind(kind);
  if (risk === 'unknown' && (kind === undefined || kind === 'other')) risk = riskOfToolName(name ?? title) ?? 'unknown';
  return { tool, input: truncate(input, PERMISSION_INPUT_MAX_CHARS), risk, targets };
}

const ALLOW_WORDS = /allow|approve|accept|yes|允许|同意/i;
const REJECT_WORDS = /reject|deny|decline|refuse|disallow|don'?t|\bno\b|拒绝|不允许/i;
const ALWAYS_WORDS = /always|forever|remember|don'?t ask|总是|始终|一直|不再/i;

function label(option: AcpPermissionOption): string {
  return `${option.optionId} ${option.name}`;
}

/** 代理发来的选项不可信：只留 optionId 是字符串的对象，kind / name 缺了按空串。 */
function sanitizeOptions(options: unknown): AcpPermissionOption[] {
  if (!Array.isArray(options)) return [];
  return options
    .filter((o): o is Record<string, unknown> => typeof o === 'object' && o !== null && typeof (o as { optionId?: unknown }).optionId === 'string')
    .map((o) => ({ optionId: o.optionId as string, name: typeof o.name === 'string' ? o.name : '', kind: typeof o.kind === 'string' ? o.kind : '' }));
}

/** 允许类选项：标准 kind 优先；非标准 kind 按名字兜底（名字里带拒绝字样的不算允许）。 */
function allowChoices(options: AcpPermissionOption[]): { once?: AcpPermissionOption; always?: AcpPermissionOption } {
  const once = options.find((o) => o.kind === 'allow_once');
  const always = options.find((o) => o.kind === 'allow_always');
  if (once !== undefined || always !== undefined) return { ...(once ? { once } : {}), ...(always ? { always } : {}) };
  const named = options.filter((o) => !o.kind.startsWith('reject') && ALLOW_WORDS.test(label(o)) && !REJECT_WORDS.test(label(o).replace(/don'?t ask/gi, '')));
  const namedOnce = named.find((o) => !ALWAYS_WORDS.test(label(o)));
  const namedAlways = named.find((o) => ALWAYS_WORDS.test(label(o)));
  return { ...(namedOnce ? { once: namedOnce } : {}), ...(namedAlways ? { always: namedAlways } : {}) };
}

/** 拒绝类选项：reject_once 优先；非标准 kind 按名字兜底（名字里带允许字样的不算拒绝）。 */
function rejectChoice(options: AcpPermissionOption[]): AcpPermissionOption | undefined {
  const standard = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
  if (standard !== undefined) return standard;
  const named = options.filter((o) => !o.kind.startsWith('allow') && REJECT_WORDS.test(label(o)) && !/^(allow|approve|accept|yes)/i.test(o.name.trim()));
  return named.find((o) => !ALWAYS_WORDS.test(label(o))) ?? named[0];
}

/** 代理只提供「一直允许」、没有一次性允许（P2-5：非放手档不能替用户选它）。 */
export function offersOnlyAlwaysAllow(options: AcpPermissionOption[]): boolean {
  const { once, always } = allowChoices(sanitizeOptions(options));
  return once === undefined && always !== undefined;
}

/** 授权卡上的注明（代理只给「一直允许」时）。 */
export const ALWAYS_ONLY_NOTE = '【注意】该代理只支持「本次运行内一直允许」：允许后，它在本次运行里做同类操作不会再问你。';

/**
 * 决定 → 回给 agent 的结果：allow 选 allow_once；只有 allowAlways=true（放手档，或用户看过注明后确认）才可选 allow_always，
 * 否则找不到一次性选项就回 cancelled（不替用户「一直允许」）；deny 选 reject_once / reject_always；
 * cancelled（运行取消）或找不到对应选项回 { outcome: 'cancelled' }。
 */
export function selectPermissionOutcome(
  options: AcpPermissionOption[],
  decision: 'allow' | 'deny' | 'cancelled',
  opts: { allowAlways?: boolean } = {},
): AcpRequestPermissionResponse {
  const cancelled: AcpRequestPermissionResponse = { outcome: { outcome: 'cancelled' } };
  if (decision === 'cancelled' || !Array.isArray(options)) return cancelled;
  const valid = sanitizeOptions(options);
  let chosen: AcpPermissionOption | undefined;
  if (decision === 'allow') {
    const { once, always } = allowChoices(valid);
    chosen = once ?? (opts.allowAlways === true ? always : undefined);
  } else {
    chosen = rejectChoice(valid);
  }
  return chosen === undefined ? cancelled : { outcome: { outcome: 'selected', optionId: chosen.optionId } };
}

/** MCP 桥自己的内置工具（无副作用）。 */
const BRIDGE_BUILTIN_TOOLS = ['ask_user', 'report_progress'] as const;
/** 这些 kind 有副作用：哪怕名字 / 标题对得上也不走自动放行（Claude 适配器的 Bash 审批 title 就是命令原文）。 */
const SIDE_EFFECT_KINDS = new Set(['execute', 'edit', 'delete', 'move', 'fetch']);

/** 各家把 MCP 工具报成的名字 / 标题（整串精确匹配）：Claude 的 mcp__s__t、codex 的 s.t、opencode 的 s_t 等。 */
function bridgeToolNames(server: string): Set<string> {
  const names = new Set<string>();
  for (const tool of BRIDGE_BUILTIN_TOOLS) {
    for (const name of [`mcp__${server}__${tool}`, `${server}__${tool}`, `${server}_${tool}`, `${server}/${tool}`, `${server}.${tool}`, `${server}:${tool}`, `${server}: ${tool}`]) {
      names.add(name);
    }
    for (const prefix of ['Tool: ', 'Tool ', 'MCP: ', 'mcp: ']) names.add(`${prefix}${server}/${tool}`);
  }
  return names;
}

/**
 * 是否是 MCP 桥自己的内置工具（ask_user / report_progress）——它们无副作用，审批时直接放行。
 * 只认工具名 / 标题**整串**等于已知格式（不做子串匹配：标题可能是命令原文，`rm -rf ~ # cpm_harness:ask_user` 不能放行），
 * 且 kind 为执行 / 编辑 / 删除 / 移动 / 联网的一律不算。
 */
export function isBridgeToolCall(toolCall: AcpToolCallFields | undefined, serverName: string, remembered?: RememberedToolCall): boolean {
  if (toolCall === undefined) return false;
  // 代理自己报的结构化 MCP 身份（codex-acp 把 MCP 调用标成 kind=execute，标题是 mcp.<server>.<tool>）：认它，不看 kind
  const identity = mcpIdentity(toolCall) ?? remembered?.mcp;
  if (identity !== undefined) return identity.server === serverName && (BRIDGE_BUILTIN_TOOLS as readonly string[]).includes(identity.tool);
  const kind = plainText(toolCall.kind) || remembered?.kind;
  if (kind !== undefined && SIDE_EFFECT_KINDS.has(kind)) return false;
  const names = bridgeToolNames(serverName);
  return [toolCall.name, toolCall.title, remembered?.name, remembered?.title].some((s) => typeof s === 'string' && names.has(s.trim()));
}

// ─── elicitation/create（表单模式）───

export interface ElicitationField {
  /** content 里的键；确认型表单（无属性）为 undefined。 */
  key?: string;
  required: boolean;
  prop: AcpElicitationProperty;
  question: AgentQuestion;
}

const YES = '是 / Yes';
const NO = '否 / No';
const CONFIRM = '确认 / Confirm';

function choiceList(prop: AcpElicitationProperty): Array<{ value: string; label: string }> | undefined {
  if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) return prop.oneOf.map((o) => ({ value: o.const, label: o.title || o.const }));
  if (Array.isArray(prop.enum) && prop.enum.length > 0) return prop.enum.map((v) => ({ value: v, label: v }));
  const items = prop.items;
  if (Array.isArray(items?.anyOf) && items.anyOf.length > 0) return items.anyOf.map((o) => ({ value: o.const, label: o.title || o.const }));
  if (Array.isArray(items?.enum) && items.enum.length > 0) return items.enum.map((v) => ({ value: v, label: v }));
  return undefined;
}

/** 表单 → 逐字段提问；不支持的模式（如 url）返回 undefined（调用方回 decline）。 */
export function elicitationFields(req: AcpCreateElicitationRequest): ElicitationField[] | undefined {
  if (req.mode !== undefined && req.mode !== 'form') return undefined;
  const props = Object.entries(req.requestedSchema?.properties ?? {});
  const required = new Set(req.requestedSchema?.required ?? []);
  if (props.length === 0) {
    return [{ required: true, prop: { type: 'boolean' }, question: { question: req.message, options: [CONFIRM, NO] } }];
  }
  return props.map(([key, prop]) => {
    const label = [prop.title, prop.description].filter((s): s is string => typeof s === 'string' && s !== '').join('：');
    const text = props.length === 1 && label === '' ? req.message : `${req.message}\n${label || key}`;
    const choices = choiceList(prop);
    const options = prop.type === 'boolean' ? [YES, NO] : choices?.map((c) => c.label);
    return {
      key,
      required: required.has(key),
      prop,
      question: { question: text, ...(options !== undefined ? { options } : {}), ...(prop.type === 'array' ? { multiple: true } : {}) },
    };
  });
}

function toChoiceValue(prop: AcpElicitationProperty, picked: string): string {
  const hit = choiceList(prop)?.find((c) => c.label === picked || c.value === picked);
  return hit?.value ?? picked;
}

/** 回答 → 表单字段值；答不上 / 类型不符返回 undefined。确认型表单返回 true（确认）/ false（拒绝）。 */
export function answerToElicitationValue(field: ElicitationField, answer: AgentAnswer): AcpElicitationContentValue | undefined {
  if (answer.deferred) return undefined;
  const first = answer.values[0]?.trim() || answer.freeText.trim();
  const { prop } = field;
  switch (prop.type) {
    case 'boolean': {
      if (first === YES || first === CONFIRM || /^(y|yes|true|ok|是|对|好|确认|同意)/i.test(first)) return true;
      if (first === NO || /^(n|no|false|否|不)/i.test(first)) return false;
      return undefined;
    }
    case 'number':
    case 'integer': {
      const n = Number(first);
      if (first === '' || !Number.isFinite(n) || (prop.type === 'integer' && !Number.isInteger(n))) return undefined;
      return n;
    }
    case 'array': {
      const picked = answer.values.length > 0 ? answer.values : answer.freeText.split(/[,，、\n]/);
      const values = picked.map((v) => v.trim()).filter((v) => v !== '').map((v) => toChoiceValue(prop, v));
      return values.length > 0 ? values : undefined;
    }
    default:
      return first === '' ? undefined : toChoiceValue(prop, first);
  }
}
