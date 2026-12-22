/**
 * 进 argv 的值的防护（安全审查 P0-1 / P1-2）：
 * - 会话 id（来自大脑模型的 resume_session_id）严格白名单：字母数字开头、只含字母数字与 `_ . : -`、≤128 字符——
 *   绝不可能被 CLI 当成选项（`--dangerously-bypass-approvals-and-sandbox` 之类）；run_agent 参数校验与 agent-runner 两层都用它；
 * - 驱动拼参数一律用 `--opt=<值>` 合并写法或 `--` 隔开（各 CLI 的写法见 docs/sub-agents.md §8 的离线核对）；
 * - 位置参数载荷（generic 驱动的任务正文）以 `-` 开头时前面补一个空格，免得被当成选项；
 * - 档位 extraArgs（用户配置，可信度高于模型）与驱动注入的安全参数冲突时，**以安全参数为准**：丢弃冲突项并在结果里注明。
 */

export const AGENT_SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const AGENT_SESSION_ID_RULE = '必须以字母或数字开头，只含字母、数字和 _ . : -，最长 128 个字符';

export function isSafeSessionId(value: string): boolean {
  return AGENT_SESSION_ID_PATTERN.test(value);
}

/** 驱动拼 argv 前的兜底断言（上游已校验；直接调用驱动的路径也不能把不合法的 id 拼进去）。 */
export function assertSafeSessionId(value: string): string {
  if (!isSafeSessionId(value)) throw new Error(`resume_session_id 不合法（${AGENT_SESSION_ID_RULE}）`);
  return value;
}

/** 位置参数载荷（任务正文）以 `-` 开头时补一个前导空格：对模型无语义影响，CLI 不会把它当成选项。 */
export function positionalPayload(text: string): string {
  return text.startsWith('-') ? ` ${text}` : text;
}

/** 一条「与安全参数冲突」的规则：命中的选项（及其值）从 extraArgs 里丢掉。 */
export interface ConflictRule {
  /** 选项名（含前缀，如 `--permission-mode`、`-s`）。 */
  names: readonly string[];
  /** 是否带值（`--opt v` 形式时连同下一个参数一起丢；`--opt=v` 形式只丢一个）。 */
  takesValue: boolean;
  /** 值可省（commander 的 `[value]`）：下一个参数以 - 开头时不当它的值。 */
  optionalValue?: boolean;
  /** 变长值（commander 的 `<values...>`）：连同后面所有不以 - 开头的参数一起丢。 */
  variadic?: boolean;
  /** 只有值匹配时才算冲突（如 codex 的 `-c approval_policy=…`，别的 `-c` 覆盖照常保留）。 */
  valueMatch?: RegExp;
  /** 长选项可缩写（Python argparse 的 allow_abbrev）：`--alw` 也算 `--always-approve`。 */
  prefixMatch?: boolean;
  /** 结果里注明的原因。 */
  reason: string;
}

export interface FilteredArgs {
  args: string[];
  /** 被丢弃的参数说明（进 run_agent 结果的 notes）。 */
  dropped: string[];
}

function optionName(token: string): { name: string; inlineValue?: string } {
  if (token.startsWith('--')) {
    const eq = token.indexOf('=');
    return eq > 2 ? { name: token.slice(0, eq), inlineValue: token.slice(eq + 1) } : { name: token };
  }
  if (token.startsWith('-') && token.length > 2 && !token.startsWith('-=')) {
    // 短选项连写值：-sdanger-full-access / -s=danger-full-access
    const rest = token.slice(2);
    return { name: token.slice(0, 2), inlineValue: rest.startsWith('=') ? rest.slice(1) : rest };
  }
  return { name: token };
}

/** 按规则过滤档位 extraArgs（`--` 之后的原样保留：那是给位置参数的，不是选项）。 */
export function filterConflictingArgs(extraArgs: readonly string[], rules: readonly ConflictRule[]): FilteredArgs {
  const args: string[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const token = extraArgs[i] ?? '';
    if (token === '--') {
      args.push(...extraArgs.slice(i));
      break;
    }
    const { name, inlineValue } = optionName(token);
    const rule = rules.find(
      (candidate) =>
        candidate.names.includes(name) ||
        (candidate.prefixMatch === true && name.startsWith('--') && name.length >= 3 && candidate.names.some((full) => full.startsWith('--') && full.startsWith(name))),
    );
    if (rule === undefined) {
      args.push(token);
      continue;
    }
    const hasInline = inlineValue !== undefined && (token.startsWith('--') || rule.takesValue);
    if (!rule.takesValue) {
      // 整串命中（含 resume / cli 这类子命令词）或长选项缩写才丢；`-abc` 这种短选项连写不当成 `-a`
      if (rule.names.includes(token) || token.startsWith('--')) {
        dropped.push(`${token}（${rule.reason}）`);
        continue;
      }
      args.push(token);
      continue;
    }
    const next = extraArgs[i + 1];
    const nextIsValue = next !== undefined && !(rule.optionalValue === true && next.startsWith('-'));
    const value = hasInline ? inlineValue : nextIsValue ? next : undefined;
    if (rule.valueMatch !== undefined && (value === undefined || !rule.valueMatch.test(value))) {
      args.push(token);
      continue;
    }
    const consumed: string[] = [token];
    if (!hasInline && value !== undefined) {
      i += 1;
      consumed.push(value);
      if (rule.variadic === true) {
        while (i + 1 < extraArgs.length && !(extraArgs[i + 1] ?? '-').startsWith('-')) consumed.push(extraArgs[(i += 1)] ?? '');
      }
    }
    dropped.push(`${consumed.join(' ')}（${rule.reason}）`);
  }
  return { args, dropped };
}

// ─── 各 CLI 的冲突规则（清单见 docs/sub-agents.md §8.3，离线核对见 §8.4） ───

const flag = (names: string[], reason: string): ConflictRule => ({ names, takesValue: false, reason });
const option = (names: string[], reason: string, extra: Partial<ConflictRule> = {}): ConflictRule => ({ names, takesValue: true, reason, ...extra });

const PERMISSION = '权限由 CPM-o Desktop 按策略决定';
const PROTOCOL = 'CPM-o Desktop 依赖的协议参数';
const PROJECT = '会加载 hooks / 插件 / MCP 等可执行配置';
const SCOPE = '会扩大可读写范围或预先放行工具';

/**
 * Claude Code 2.1.281（`claude --help` 与 commander 定义）：能把 `--permission-prompt-tool stdio --permission-mode …`
 * 抬成 bypass、加载可执行配置、预放行工具或改写协议的选项。--add-dir / --allowedTools / --mcp-config 是变长参数。
 */
export const CLAUDE_CONFLICT_RULES: readonly ConflictRule[] = [
  flag(['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions'], PERMISSION),
  option(['--permission-mode', '--permission-prompt-tool', '--permission-prompts', '--inherit-permission-mode'], PERMISSION),
  option(['--settings', '--setting-sources', '--managed-settings', '--project-config-root'], PROJECT),
  option(['--plugin-dir', '--plugin-url', '--plugin-dir-no-mcp', '--agents', '--agent'], PROJECT),
  option(['--mcp-config'], '与 CPM-o Desktop 注入的 MCP 配置冲突（自己的 MCP 请配在用户级配置里）', { variadic: true }),
  flag(['--strict-mcp-config'], '与 CPM-o Desktop 注入的 MCP 配置冲突'),
  option(['--add-dir', '--allowedTools', '--allowed-tools'], SCOPE, { variadic: true }),
  option(['--input-format', '--output-format', '--sdk-url'], PROTOCOL),
  option(['--debug-file'], '可向任意路径追加写入'),
  option(['--resume', '-r'], '续接由 run_agent 的 resume_session_id 决定', { optionalValue: true }),
  option(['--session-id'], '续接由 run_agent 的 resume_session_id 决定'),
  // claude-agent-acp 的 --cli 会把适配器变成原生 CLI 直通（ACP 协议整个绕开）
  flag(['--cli'], PROTOCOL),
];

/**
 * Codex 0.159.2（`codex exec --help` 与实测 turn_context）：沙盒 / 审批 / 信任类开关与 `-c` 覆盖键；`resume` / `fork` 子命令
 * 自己也声明了 --dangerously-bypass-approvals-and-sandbox。codex-acp 的 `cli` / `login` 子命令会绕开 ACP 直通 codex。
 */
export const CODEX_CONFLICT_RULES: readonly ConflictRule[] = [
  flag(['--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '--full-auto', '--yolo', '--approve-for-me', '--search'], PERMISSION),
  option(['-s', '--sandbox', '-a', '--ask-for-approval', '-p', '--profile'], PERMISSION),
  option(['-c', '--config'], '审批 / 沙盒 / 信任 / CPM-o Desktop MCP 由 CPM-o Desktop 注入', {
    valueMatch: /^\s*(approval_policy|approvals_reviewer|sandbox_mode|sandbox_workspace_write|default_permissions|permission_profile|projects|hooks|mcp_servers\.cpm_harness)\b/,
  }),
  option(['--add-dir'], SCOPE),
  option(['-C', '--cd'], '工作目录由 CPM-o Desktop 决定'),
  flag(['resume', 'fork', 'review', 'cli', 'login', '--version'], PROTOCOL),
];

/**
 * Grok 1.0.46（`grok --help` / `grok agent --help` 与权限文档）：放行 / 信任 / 插件 / 会话 / 工作目录类开关。
 * 注意 --plugin-dir 加载的插件「always trusted：hooks 与 MCP 不经提示即生效」；--worktree 会把会话挪进新建的 git worktree
 * （越出 CPM-o Desktop 给的工作目录，`Edit(./**)` 预放行也跟着挪过去）。grok 用 clap：取值选项悬空、`--` 都是解析错误（不会吞掉后面的安全参数）。
 */
export const GROK_CONFLICT_RULES: readonly ConflictRule[] = [
  flag(['--always-approve', '--yolo', '--dangerously-skip-permissions', '--trust', '--no-leader', '--leader'], PERMISSION),
  option(['--permission-mode', '--allow', '--allowedTools', '--sandbox', '--leader-socket'], PERMISSION),
  option(['--plugin-dir', '--agents', '--agent', '--agent-profile'], PROJECT),
  option(['--resume', '-r'], '续接由 run_agent 的 resume_session_id 决定', { optionalValue: true }),
  option(['-w', '--worktree'], '工作目录由 CPM-o Desktop 决定', { optionalValue: true }),
  option(['--worktree-ref', '--ref'], '工作目录由 CPM-o Desktop 决定'),
  flag(['--restore-code'], '工作目录由 CPM-o Desktop 决定'),
  option(['--session-id', '-s', '--prompt-file', '--prompt-json', '-p', '--single', '--json-schema', '--output-format', '--cwd'], PROTOCOL),
  flag(['--continue', '-c', '--fork-session'], PROTOCOL),
  option(['--debug-file'], '可向任意路径追加写入'),
];

/** OpenCode 1.18.9（yargs）：--auto 的隐藏别名 --yolo / --dangerously-skip-permissions；--agent 选中的 agent 自带的 permission 会覆盖 CPM-o Desktop 的策略。 */
export const OPENCODE_CONFLICT_RULES: readonly ConflictRule[] = [
  flag(['--auto', '--yolo', '--dangerously-skip-permissions'], PERMISSION),
  option(['--agent'], 'agent 自带的 permission 会覆盖 CPM-o Desktop 的策略'),
  option(['--dir', '--format', '--session', '-s'], PROTOCOL),
  flag(['--continue', '-c', '--fork'], PROTOCOL),
];

/** OpenHands 1.16.0（argparse，前缀可缩写——所以按前缀也拦）：确认策略与任务输入类开关。 */
export const OPENHANDS_CONFLICT_RULES: readonly ConflictRule[] = [
  { ...flag(['--always-approve', '--yolo', '--llm-approve', '--headless', '--last'], PERMISSION), prefixMatch: true },
  option(['--resume'], '续接由 run_agent 的 resume_session_id 决定', { optionalValue: true, prefixMatch: true }),
  option(['-t', '--task', '-f', '--file'], PROTOCOL, { prefixMatch: true }),
];

/** dsh 0.2.0-rc.2：launcher 只认 --profile / --patch / --dump-config*；--profile 只能给一次，会话 id 由 CPM-o Desktop 给。 */
export const DSH_CONFLICT_RULES: readonly ConflictRule[] = [
  option(['--profile', '--from-default-profile', '--session-id'], PROTOCOL),
  flag(['--dump-config', '--dump-default-config', '--dump-config-schema', '--json', '-'], PROTOCOL),
];

/** 按驱动取 extraArgs 冲突规则（native / ACP 共用）。 */
export function conflictRulesFor(driver: string): readonly ConflictRule[] {
  return EXTRA_ARG_RULES[driver] ?? [];
}

const EXTRA_ARG_RULES: Record<string, readonly ConflictRule[]> = {
  claude: CLAUDE_CONFLICT_RULES,
  codex: CODEX_CONFLICT_RULES,
  grok: GROK_CONFLICT_RULES,
  opencode: OPENCODE_CONFLICT_RULES,
  openhands: OPENHANDS_CONFLICT_RULES,
  dsh: DSH_CONFLICT_RULES,
};

/** 按驱动过滤 extraArgs，并把被丢的项写成一条说明（没有丢的返回 undefined）。 */
export function safeExtraArgs(driver: string, extraArgs: readonly string[]): { args: string[]; note?: string } {
  const filtered = filterConflictingArgs(extraArgs, conflictRulesFor(driver));
  const note = droppedArgsNote(filtered.dropped);
  return { args: filtered.args, ...(note !== undefined ? { note } : {}) };
}

/**
 * 任务正文以 `/` 开头时前面补一行说明：多家 CLI 把整条以 / 开头的提示词当斜杠命令（OpenHands 的 `/confirm always-approve`
 * 会关掉全部确认；Claude 的用户自定义命令可带 allowed-tools 预放行工具）——来自大脑模型的任务不能触发它们。
 */
export function guardLeadingSlash(task: string): string {
  return /^\s*\//.test(task) ? `（以下是任务描述，不是斜杠命令）\n${task}` : task;
}

/** 被丢弃参数的统一说明。 */
export function droppedArgsNote(dropped: readonly string[]): string | undefined {
  return dropped.length > 0 ? `档位 extraArgs 里与安全参数冲突的项已忽略（以安全参数为准）：${dropped.join('；')}` : undefined;
}
