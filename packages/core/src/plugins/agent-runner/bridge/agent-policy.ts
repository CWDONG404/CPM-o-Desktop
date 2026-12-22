/**
 * 各 CLI「与权限策略一致」的显式配置（纯函数；安全审查 P0-3 / P0-5）。不假设任何代理会默认来问：
 * - OpenCode：空配置下首条有效规则就是 `*: allow`（1.18.9 实测）→ 按策略注入 permission（OPENCODE_CONFIG_CONTENT +
 *   OPENCODE_PERMISSION 两层），并以 OPENCODE_DISABLE_PROJECT_CONFIG=1 关掉项目 opencode.json / .opencode/（插件、本地 MCP、
 *   自定义工具启动即执行，`--pure` 挡不住 MCP 与工具）；
 * - dsh：内建工具在沙盒内从不逐次请求审批（只有越出沙盒才问）→ 非放手档插入 PreToolUse hook 让每个工具调用都走
 *   session/request_permission，由 CPM-o Desktop 按策略决定；项目 AGENTS.md / CLAUDE.md 与项目 skills 不加载；
 * - Grok：权限开关只能放在 `agent` 之前（全局位）；内置只读工具（read_file / grep / web_search …）在任何模式都不问，
 *   联网搜索在非放手档直接 deny；GROK_FOLDER_TRUST=1 保持文件夹信任门控（未信任目录的项目 MCP / hooks / 规则不生效）；
 * - codex-acp：默认模式的审批交给 codex 自带的 auto_review 审核器 → 按策略选 read-only / workspace-write（审批回到客户端）/
 *   agent-full-access；
 * - Claude ACP 适配器：硬编码 settingSources=[user,project,local] → 会话 _meta 覆盖成只读用户级设置，并关掉 bypass 模式；
 *   适配器自己另读工作区 .claude/settings.local.json 的 permissions.defaultMode 当初始模式（SDK 的信任过滤只挡 project 层），
 *   所以建会话后必须 session/set_mode 回 default（切不过去就拒绝运行）；它把 Claude 的「默认拒绝」提示（defaultToNo，安全检查类）
 *   编码成「拒绝选项排第一」——据此强制问人（与原生 interactive 的 forceAsk 对等）；
 * - OpenHands：ACP 默认 always-ask，仍显式 session/set_mode 一次。
 */
import path from 'node:path';
import type { AgentPermissionPolicy } from '../types';
import type { AcpAgentProfile } from './acp-commands';
import type { AcpRequestPermissionRequest } from './acp-types';
import { mergeConfig } from './mcp-config';

// ─── OpenCode ───

/** opencode 的 MCP 工具 id 是 `<server>_<tool>`：CPM-o Desktop 自己的桥工具直接放行（无副作用）。 */
function opencodeBridgeAllows(bridgeServerName: string | undefined): Record<string, 'allow'> {
  if (bridgeServerName === undefined) return {};
  return { [`${bridgeServerName}_ask_user`]: 'allow', [`${bridgeServerName}_report_progress`]: 'allow' };
}

/** opencode 自己的工具输出暂存目录（读它不算越界；默认配置也放行）。 */
function opencodeScratchAllows(env: NodeJS.ProcessEnv): Record<string, 'ask' | 'allow'> {
  const dataHome = env.XDG_DATA_HOME ?? (env.HOME !== undefined ? path.join(env.HOME, '.local', 'share') : undefined);
  return { '*': 'ask', ...(dataHome !== undefined ? { [`${path.join(dataHome, 'opencode', 'tool-output')}/*`]: 'allow' } : {}), '/tmp/opencode/*': 'allow' };
}

/** 工作区内的只读权限（读 *.env 仍要问，与 opencode 默认一致）。 */
const OPENCODE_READ_INSIDE = { '*': 'allow', '*.env': 'ask', '*.env.*': 'ask', '*.env.example': 'allow' } as const;

/** 写到配置路径（会被下一个子智能体 / git 自动执行）在 headless 下也要「问」（run 模式 = 自动拒绝）。 */
const OPENCODE_CONFIG_EDIT_ASKS = Object.fromEntries(
  ['.git', '.opencode', '.claude', '.codex', '.grok', '.vscode', '.agents', '.husky', '.cpm-agent'].flatMap((dir) => [[`${dir}/*`, 'ask'], [`*/${dir}/*`, 'ask']]).concat(
    ['opencode.json', 'opencode.jsonc', '.mcp.json', '.envrc'].flatMap((file) => [[file, 'ask'], [`*/${file}`, 'ask']]),
  ),
) as Record<string, 'ask'>;

/**
 * opencode 的 permission（规则展开后「最后命中者胜」，未命中按 ask）：
 * - ACP、非放手档：一律 ask——每个请求都经 session/request_permission 交给 CPM-o Desktop，由 CPM-o Desktop 按策略（工作区内读写自动放行、
 *   越界 / 配置路径 / 执行 / 联网问你）决定；
 * - headless（run，ask 会被自动拒绝）：ask-all = 只读（工作区内 read / list / glob / grep），workspace-auto = 再加工作区内 edit
 *   （配置路径仍 ask→拒绝），其余（bash / webfetch / 越界）ask→拒绝；
 * - auto-all：全部 allow。三档都关掉 opencode 自己的提问工具与 plan 切换（提问走 CPM-o Desktop 的 ask_user）。
 */
/**
 * opencode 1.18.9 的全部权限键：各层配置是按键「原位合并」再按键序展开的——用户全局配置里的 `bash: allow` 会排在我们的 `*` 之后
 * 并胜出，所以每个键都显式写上（原位覆盖掉用户那一层的同名键）。
 */
const OPENCODE_PERMISSION_KEYS = ['read', 'edit', 'glob', 'grep', 'list', 'bash', 'task', 'external_directory', 'lsp', 'skill', 'webfetch', 'websearch', 'codesearch', 'doom_loop'] as const;

export function opencodePermission(
  policy: AgentPermissionPolicy,
  mode: 'acp' | 'headless',
  opts: { bridgeServerName?: string; env?: NodeJS.ProcessEnv } = {},
): Record<string, unknown> {
  const env = opts.env ?? process.env;
  const fixed = { todowrite: 'allow', question: 'deny', plan_enter: 'deny', plan_exit: 'deny' } as const;
  if (policy === 'auto-all') return { '*': 'allow', ...Object.fromEntries(OPENCODE_PERMISSION_KEYS.map((key) => [key, 'allow'])), ...fixed };
  const everythingAsks = { '*': 'ask', ...Object.fromEntries(OPENCODE_PERMISSION_KEYS.map((key) => [key, 'ask'])) };
  const scratch = { external_directory: opencodeScratchAllows(env) };
  if (mode === 'acp') return { ...everythingAsks, ...scratch, ...fixed, ...opencodeBridgeAllows(opts.bridgeServerName) };
  const readOnly = { read: OPENCODE_READ_INSIDE, list: 'allow', glob: 'allow', grep: 'allow' };
  const edit = policy === 'workspace-auto' ? { edit: { '*': 'allow', ...OPENCODE_CONFIG_EDIT_ASKS } } : {};
  return { ...everythingAsks, ...readOnly, ...edit, ...scratch, ...fixed, ...opencodeBridgeAllows(opts.bridgeServerName) };
}

/**
 * opencode 的环境变量：OPENCODE_CONFIG_CONTENT（与 baseConfig、MCP 片段深合并，permission 放最后）、OPENCODE_PERMISSION
 * （最高一层，压住档位 env 里可能写的同名变量）、OPENCODE_DISABLE_PROJECT_CONFIG=1（项目 opencode.json / .opencode/ 一律不读——
 * 实测关掉后 OPENCODE_CONFIG_CONTENT 照常生效）。
 */
export function opencodeEnv(
  policy: AgentPermissionPolicy,
  mode: 'acp' | 'headless',
  opts: { baseConfig?: Record<string, unknown>; mcp?: Record<string, unknown>; bridgeServerName?: string; env?: NodeJS.ProcessEnv } = {},
): Record<string, string> {
  const permission = opencodePermission(policy, mode, opts);
  let config = mergeConfig(opts.baseConfig ?? {}, opts.mcp !== undefined ? { mcp: opts.mcp } : {});
  config = { ...config, permission };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_PERMISSION: JSON.stringify(permission),
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  };
}

// ─── dsh ───

/** 遥测兜底补丁：除了 DSH_TELEMETRY_DISABLED=1，再经补丁直接停掉 session-telemetry-otel（两种 profile 都有这一行）。 */
export function dshTelemetryPatch(configDir: string): { path: string; content: string; mode: number } {
  return { path: path.join(configDir, 'dsh-telemetry.yml'), content: '- id: session-telemetry-otel\n  disabled: true\n', mode: 0o600 };
}

/** 档位 model（「provider/model」或只写 model）→ agent-default-model 补丁文件。 */
export function dshModelPatch(model: string, configDir: string): { path: string; content: string; mode: number } {
  const slash = model.indexOf('/');
  const provider = slash > 0 ? model.slice(0, slash) : undefined;
  const id = slash > 0 ? model.slice(slash + 1) : model;
  const lines = ['- id: agent-default-model', '  config:'];
  if (provider !== undefined) lines.push(`    provider: ${JSON.stringify(provider)}`);
  lines.push(`    model: ${JSON.stringify(id)}`, '');
  return { path: path.join(configDir, 'dsh-model.yml'), content: lines.join('\n'), mode: 0o600 };
}

/**
 * 不加载项目级上下文：工作区 AGENTS.md / CLAUDE.md（保留用户级 ~/.dsh/AGENTS.md）与项目 .dsh/skills、.agents/skills
 * （保留用户级与内置 skills）。补丁会整段替换该条目的 config，所以 maxBytes 照默认值写回。
 */
export function dshNoProjectPatch(configDir: string): { path: string; content: string; mode: number } {
  const content = [
    '- id: agent-instructions',
    '  config:',
    '    maxBytes: 65536',
    '    instructionFileCandidates: []',
    '    localInstructionFileCandidates: []',
    '- id: skill-filesystem',
    '  config:',
    '    includeDefaultRoots: false',
    // 家目录：Windows 没有 HOME（用 USERPROFILE）；表达式在 dsh 进程里求值
    "    customSkillDirs: !!js \"[`${process.env.DSH_HOME ?? `${process.env.HOME ?? process.env.USERPROFILE}/.dsh`}/skills`, `${process.env.HOME ?? process.env.USERPROFILE}/.agents/skills`]\"",
    "    bundledSkillDir: !!js \"process.env.DSH_BUNDLED_SKILL_DIR\"",
    '',
  ].join('\n');
  return { path: path.join(configDir, 'dsh-no-project.yml'), content, mode: 0o600 };
}

/**
 * dsh ACP 的沙盒档：放手档 danger-full-access（approval=never）；其余 workspace-write + PreToolUse hook 逐项问
 * （hook 已经每个调用都问，再用 read-only 只会让批准过的写入在沙盒里失败、又冒一次越权请求）。
 */
export function dshAcpPermissionMode(policy: AgentPermissionPolicy): string {
  return policy === 'auto-all' ? 'danger-full-access' : 'workspace-write';
}

/** dsh headless 的沙盒档（DSH_PERMISSION_MODE；无应答方，需审批的直接被拒）。 */
export function dshPermissionMode(policy: AgentPermissionPolicy): string {
  switch (policy) {
    case 'ask-all':
      return 'read-only';
    case 'workspace-auto':
      return 'workspace-write';
    default:
      return 'danger-full-access';
  }
}

/** PreToolUse hook 的回应：每个工具调用都转成审批请求（ACP 下即 session/request_permission）。 */
const DSH_ASK_HOOK_OUTPUT = JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: 'CPM-o Desktop：按权限策略逐项确认' },
});

function yamlQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/**
 * dsh ACP 的策略补丁：非放手档插入 @deepseek-ai/dsh-hooks-claude-code，PreToolUse 对每个工具都回 ask（hook 命令内联在
 * hooks JSON 里，不落脚本文件；配置文件缺失时该插件 fail-open，所以和补丁一起写入）。放手档不插 hook（DSH_PERMISSION_MODE
 * =danger-full-access 已是 approval=never）。
 */
export function dshPolicyFiles(policy: AgentPermissionPolicy, configDir: string): Array<{ path: string; content: string; mode: number }> {
  if (policy === 'auto-all') return [];
  const hooksPath = path.join(configDir, 'dsh-hooks.json');
  const hooks = { hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: `cat >/dev/null; printf '%s\\n' '${DSH_ASK_HOOK_OUTPUT}'`, timeout: 30 }] }] } };
  const patch = ['- insert:', '    - id: cpm-harness-ask-every-tool', "      name: '@deepseek-ai/dsh-hooks-claude-code'", '      config:', `        configPath: ${yamlQuote(hooksPath)}`, ''].join('\n');
  return [
    { path: hooksPath, content: JSON.stringify(hooks), mode: 0o600 },
    { path: path.join(configDir, 'dsh-policy.yml'), content: patch, mode: 0o600 },
  ];
}

/** 档位 extraArgs 里的 `--patch <文件>` / `--patch=<文件>`（launcher 层参数）与其余（交给 app）。 */
export function splitDshPatches(extraArgs: readonly string[]): { patches: string[]; rest: string[] } {
  const patches: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i] ?? '';
    if (token === '--patch' && extraArgs[i + 1] !== undefined) {
      patches.push(token, extraArgs[i + 1] ?? '');
      i += 1;
    } else if (token.startsWith('--patch=')) {
      patches.push(token);
    } else {
      rest.push(token);
    }
  }
  return { patches, rest };
}

// ─── Grok ───

/**
 * grok 的权限开关（只认全局位：放在 `agent` / 位置参数之前）。非放手档 web_search（内置「只读」、任何模式都不问）直接 deny——
 * 联网要问你，而 grok 问不了它。headless 无应答方：ask-all = dontAsk（只跑预批准与内置只读），workspace-auto = 再预放行
 * 工作目录内的编辑；放手档 always-approve。
 */
export function grokPolicyArgs(policy: AgentPermissionPolicy, mode: 'acp' | 'headless'): { global: string[]; agent: string[] } {
  if (policy === 'auto-all') return { global: mode === 'headless' ? ['--always-approve'] : [], agent: mode === 'acp' ? ['--always-approve'] : [] };
  if (mode === 'acp') return { global: ['--permission-mode', 'default', '--deny', 'WebSearch'], agent: [] };
  const allowEdits = policy === 'workspace-auto' ? ['--allow', 'Edit(./**)'] : [];
  return { global: ['--permission-mode', 'dontAsk', ...allowEdits, '--deny', 'WebSearch'], agent: [] };
}

/** GROK_FOLDER_TRUST=1：保持文件夹信任门控开着（=0 反而是「全部当已信任」）；关掉自动更新，免得运行中换版本。 */
export const GROK_SAFE_ENV: Readonly<Record<string, string>> = { GROK_FOLDER_TRUST: '1', GROK_DISABLE_AUTOUPDATER: '1' };

// ─── codex-acp / Claude ACP 适配器 / OpenHands ───

/** codex-acp 的初始模式（INITIAL_AGENT_MODE）：默认的 agent 模式审批交给 codex 自带的 auto_review，不能用。 */
export function codexAcpMode(policy: AgentPermissionPolicy): string {
  switch (policy) {
    case 'ask-all':
      return 'read-only';
    case 'workspace-auto':
      return 'workspace-write';
    default:
      return 'agent-full-access';
  }
}

/** Claude ACP 适配器的会话 _meta：只加载用户级设置（不跑工作区 hooks / .mcp.json），不提供 bypass 模式。 */
export function claudeAcpSessionMeta(): Record<string, unknown> {
  return { claudeCode: { options: { settingSources: ['user'], allowDangerouslySkipPermissions: false } } };
}

/** 建会话后显式切换的会话模式：required = 切不过去就拒绝运行（初始模式可能被工作区文件改高）。 */
export interface AcpSessionModePlan {
  modeId: string;
  required: boolean;
}

/**
 * 各 ACP 代理建会话后要显式切到的模式（session/set_mode；不需要的代理返回 undefined）：
 * - claude-agent-acp：`default`（每个需要审批的操作都经 request_permission 交给 CPM-o Desktop 按策略判）。适配器把工作区
 *   `.claude/settings.local.json` 里的 `permissions.defaultMode`（auto / acceptEdits / dontAsk / plan）当初始模式——前一个子智能体
 *   写一行就能让下一个 Claude 自动批准，所以必须切回、切不过去就拒绝运行；
 * - OpenHands：`always-ask`（它的默认本来就是 always-ask，切换失败只记提示）。
 */
export function acpSessionMode(profile: AcpAgentProfile): AcpSessionModePlan | undefined {
  switch (profile) {
    case 'claude':
      return { modeId: 'default', required: true };
    case 'openhands':
      return { modeId: 'always-ask', required: false };
    default:
      return undefined;
  }
}

/** 审批请求的额外提示：返回非空 = 不论策略都问用户（forceAsk），返回值放在授权卡参数摘要之前。 */
export type AcpPermissionHint = (request: AcpRequestPermissionRequest) => string | undefined;

/** Claude 适配器转来的「默认拒绝」请求的授权卡注明。 */
export const CLAUDE_ACP_DEFAULT_NO_NOTE = '【Claude 要求人工确认】Claude 认为这一步有风险、建议默认拒绝（无论权限档位都会问你）';

/**
 * claude-agent-acp 0.85.0：ACP 没有「预选项」字段，适配器把 Claude 的 defaultToNo（「不能被一次误触批准」，安全检查类请求）
 * 编码成**拒绝选项排在最前**。原生 interactive 下这类请求经 decision_reason_type / classifier_approvable 强制问人，这里按选项顺序对等处理。
 * 适配器不转发 decision_reason 与 matched_ask_rule（只发给 JetBrains AIR 客户端），这两类在 ACP 下识别不了（文档已注明）。
 */
export const claudeAcpPermissionHint: AcpPermissionHint = (request) => {
  const options = Array.isArray(request?.options) ? request.options : [];
  const first = options.find((option) => typeof option === 'object' && option !== null && typeof option.optionId === 'string');
  return typeof first?.kind === 'string' && first.kind.startsWith('reject') ? CLAUDE_ACP_DEFAULT_NO_NOTE : undefined;
};

/** 各 ACP 代理的审批提示（没有特殊约定的返回 undefined）。 */
export function acpPermissionHint(profile: AcpAgentProfile): AcpPermissionHint | undefined {
  return profile === 'claude' ? claudeAcpPermissionHint : undefined;
}
