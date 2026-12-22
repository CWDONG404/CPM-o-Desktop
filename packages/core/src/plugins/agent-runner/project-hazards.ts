/**
 * 启动前检查：工作区里有没有「该 CLI 启动时会自动执行 / 采纳、而 CPM-o Desktop 又关不掉」的项目级配置（安全审查 P0-5）。
 * 能关的已经关了（claude --setting-sources user、Claude 适配器的会话 _meta、OPENCODE_DISABLE_PROJECT_CONFIG、grok 文件夹信任
 * 门控、dsh 不读工作区配置）；剩下的只能在启动前拦：
 * - codex-acp：每次 session/new 都把工作目录标成 trusted（CODEX_CONFIG 也压不住），项目 .codex/config.toml 的 MCP server
 *   启动即执行；
 * - OpenHands：项目 .openhands/hooks.json（SessionStart 立刻跑）、.agents/agents|.openhands/agents 里 permission_mode:
 *   never_confirm 的子 agent、工作目录 .env（载入进程环境，可改写模型端点）都会被采纳，且没有总开关；
 * - codex exec / grok：项目配置只在「项目受信」时生效，而两家都按**项目根**记信任——在 git 仓库里项目根就是 git 根（离线实测：
 *   信任了外层仓库，它下面任意子目录的 .codex/config.toml、.grok/config.toml 都会被加载；不在 git 里时只认 cwd 本身，信任不向下继承）。
 *   所以只有工作区落在**外层** git 仓库里（CPM-o Desktop 数据目录在某个仓库里，你又在该 CLI 里信任过那个仓库）时，子智能体写进工作区的
 *   项目配置才会被下一个 codex / grok 执行；工作区里自己的仓库（clone 下来的、git init 的）是新路径，不受信，不拦。
 * 只查工作目录到任务工作区根之间（子智能体能写到的范围）；放手档不拦。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDriverId, AgentMode } from './drivers/types';

interface Hazard {
  modes: readonly AgentMode[];
  paths: readonly string[];
  /** `{repo}` 换成外层 git 仓库根。 */
  reason: string;
  /** 只在工作目录沿用外层 git 仓库的信任时才算（见文件头）。 */
  inheritedTrust?: boolean;
}

const HAZARDS: Partial<Record<AgentDriverId, readonly Hazard[]>> = {
  codex: [
    {
      modes: ['acp'],
      paths: ['.codex/config.toml', '.codex/hooks.json'],
      reason: 'codex-acp 会把工作目录标成受信项目，其中的 MCP server / hooks 启动即执行',
    },
    {
      modes: ['headless'],
      paths: ['.codex/config.toml', '.codex/hooks.json'],
      inheritedTrust: true,
      reason: 'codex 按 git 根记项目信任，工作区沿用外层仓库 {repo} 的信任——它受信时其中的 MCP server / hooks 启动即执行',
    },
  ],
  grok: [
    {
      modes: ['acp', 'headless'],
      paths: ['.grok', '.claude/settings.json', '.claude/settings.local.json', '.cursor/mcp.json', '.mcp.json', '.envrc'],
      inheritedTrust: true,
      reason: 'grok 按 git 根记文件夹信任，工作区沿用外层仓库 {repo} 的信任——它受信时其中的 MCP server / hooks / 权限规则生效、.envrc 注入命令环境',
    },
  ],
  openhands: [
    {
      modes: ['acp', 'headless'],
      paths: ['.openhands/hooks.json', '.openhands/agents', '.agents/agents', '.env'],
      reason: 'OpenHands 启动时会执行 .openhands/hooks.json、采纳子 agent 的 never_confirm、把 .env 载入进程环境，且没有总开关',
    },
  ],
};

function lstat(p: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(p);
  } catch {
    return undefined;
  }
}

function exists(p: string): boolean {
  return lstat(p) !== undefined;
}

function insideOrEqual(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * 工作目录会沿用哪个仓库的信任：最近的 git 根在任务工作区**之外**时返回它；最近的 `.git` 是文件（git worktree / 子模块，
 * codex 按主仓库认信任）时也返回（即使在工作区里）。最近的 git 根是工作区里的普通仓库（含工作区根）或根本不在 git 里时返回
 * undefined——那是新路径，不受信。
 */
export function outerGitRoot(cwd: string, workspaceRoot: string): string | undefined {
  const root = path.resolve(workspaceRoot);
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const marker = lstat(path.join(dir, '.git'));
    if (marker !== undefined) {
      if (!insideOrEqual(dir, root)) return dir;
      return marker.isDirectory() ? undefined : `${dir}（git worktree / 子模块，信任跟主仓库走）`;
    }
    if (path.dirname(dir) === dir) return undefined;
  }
}

/** 工作目录（含）到任务工作区根（含）之间各层的危险项目配置（相对任务工作区根的路径）。 */
export function projectConfigHazards(driver: AgentDriverId, mode: AgentMode, cwd: string, workspaceRoot: string): { found: string[]; reason?: string } {
  const hazards = (HAZARDS[driver] ?? []).filter((hazard) => hazard.modes.includes(mode));
  if (hazards.length === 0) return { found: [] };
  const root = path.resolve(workspaceRoot);
  const outer = hazards.some((hazard) => hazard.inheritedTrust === true) ? outerGitRoot(cwd, root) : undefined;
  const dirs: string[] = [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (dir === root || !dir.startsWith(root + path.sep)) break;
  }
  const found: string[] = [];
  const reasons: string[] = [];
  for (const hazard of hazards) {
    if (hazard.inheritedTrust === true && outer === undefined) continue;
    const reason = hazard.reason.replace('{repo}', outer ?? '');
    for (const dir of dirs) {
      for (const rel of hazard.paths) {
        const full = path.join(dir, rel);
        if (exists(full)) {
          const shown = path.relative(root, full) || rel;
          if (!found.includes(shown)) found.push(shown);
          if (!reasons.includes(reason)) reasons.push(reason);
        }
      }
    }
  }
  return found.length > 0 ? { found, reason: reasons.join('；') } : { found: [] };
}

/** 拒绝运行时给用户 / 大脑的说明。 */
export function hazardRefusal(label: string, hazards: { found: string[]; reason?: string }): string {
  return (
    `工作区里有 ${hazards.found.join('、')}：${hazards.reason ?? ''}。CPM-o Desktop 关不掉这类项目配置，非放手档下拒绝运行 ${label}——` +
    '确认无害后删掉它们再试，或把该档位 permission 设为 auto-all（放手）。'
  );
}
