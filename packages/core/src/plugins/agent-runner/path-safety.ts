/**
 * 路径安全判定（子智能体审批的越界 / 配置路径判定、workdir 解析、大脑 file_read / file_write / open_path 共用）。
 *
 * - insideDir：**字面路径与真实路径都必须**落在目录之内（真实路径跟随符号链接；工作区里一个指向外面的链接不能把读写带出去）；
 * - realpathLoose：按字面逐级解析——`a/link/../b` 里的 `..` 在跟随 link 之后再算（与 OS 打开文件的语义一致），
 *   不存在的尾段原样接上；
 * - isAgentConfigPath：会被下一个子智能体 / git / 编辑器自动加载甚至执行的配置路径（`.claude/`、`.git/`、`opencode.json` …），
 *   写入它们要按需问用户；
 * - collectTargets：从**未截断**的工具参数对象里收集路径类字段（审批判定不能用截断后的摘要）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 符号链接跟随层数上限（与内核 ELOOP 上限同量级）。 */
const MAX_LINK_HOPS = 40;

/**
 * 真实路径：按字面找最近的已存在祖先解析符号链接（不做词法规整），不存在的尾段原样接上。
 * **悬空链接**（目标还不存在）照样跟到目标：写入会顺着它在目标处建文件，不能按「不存在的尾段」当成工作区内。
 */
export function realpathLoose(p: string, hops = 0): string {
  const tail: string[] = [];
  let current = p;
  for (let guard = 0; guard < 4096; guard += 1) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch {
      const link = hops < MAX_LINK_HOPS ? readLinkOrUndefined(current) : undefined;
      if (link !== undefined) {
        const target = path.isAbsolute(link) ? link : `${path.dirname(current)}${path.sep}${link}`;
        return path.join(realpathLoose(target, hops + 1), ...tail);
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
  return path.resolve(p);
}

function readLinkOrUndefined(p: string): string | undefined {
  try {
    return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : undefined;
  } catch {
    return undefined;
  }
}

export function lexicallyInside(p: string, root: string): boolean {
  return p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/** 相对路径按 dir 拼成绝对路径（不规整：保留 `..` 给 realpathLoose 按 OS 语义解析）。 */
function rawAbsolute(p: string, root: string): string {
  return path.isAbsolute(p) ? p : `${root}${path.sep}${p}`;
}

/**
 * p 是否落在 dir 之内（含 dir 自身；相对路径按 dir 解析）：字面路径（规整后）在 dir 或 dir 的真实路径之下，
 * **且**真实路径（跟随符号链接）在 dir 的真实路径之下。`~` 开头的路径（会被展开到家目录）一律算越界。
 */
export function insideDir(p: string, dir: string): boolean {
  if (p.startsWith('~') || p.includes('\0')) return false;
  const root = path.resolve(dir);
  const realRoot = realpathLoose(root);
  const raw = rawAbsolute(p, root);
  const literal = path.resolve(raw);
  if (!lexicallyInside(literal, root) && !lexicallyInside(literal, realRoot)) return false;
  return lexicallyInside(realpathLoose(raw), realRoot);
}

/**
 * 工作区里会被自动加载 / 执行的配置路径（任意层级的路径段；大小写不敏感——macOS 默认文件系统不区分大小写）：
 * 各家 CLI 的项目配置目录（hooks、MCP server、插件、子 agent 都在里面）、git 元数据（hooks / config 的 core.hooksPath、
 * fsmonitor 能执行命令）、编辑器 / 容器配置、CPM-o Desktop 自己的运行日志目录；外加 Claude Code 自己的安全检查名单
 * （2.1.281 二进制里的受保护目录与敏感文件：包管理器 / 构建 / git hook 管理器的配置都能在下次构建或提交时执行命令）。
 */
const CONFIG_DIR_SEGMENTS = new Set([
  '.claude',
  '.codex',
  '.grok',
  '.opencode',
  '.openhands',
  '.agents',
  '.dsh',
  '.deepseek',
  '.cursor',
  '.vscode',
  '.idea',
  '.zed',
  '.git',
  '.husky',
  '.cargo',
  '.devcontainer',
  '.yarn',
  '.mvn',
  '.cpm-agent',
]);
const CONFIG_FILE_NAMES = new Set([
  '.mcp.json',
  'opencode.json',
  'opencode.jsonc',
  '.envrc',
  '.claude.json',
  '.gitconfig',
  '.gitmodules',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnpmfile.cjs',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  'bunfig.toml',
  '.bunfig.toml',
  '.bazelrc',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  'lefthook.yaml',
  '.lefthook.yml',
  '.lefthook.yaml',
  '.devcontainer.json',
  'gradle-wrapper.properties',
  'maven-wrapper.properties',
  '.ripgreprc',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.zshenv',
  '.profile',
]);

function hasConfigSegment(relative: string): boolean {
  if (relative === '' || relative.startsWith('..')) return false;
  const segments = relative.split(path.sep).map((segment) => segment.toLowerCase());
  const file = segments[segments.length - 1] ?? '';
  if (segments.some((segment) => CONFIG_DIR_SEGMENTS.has(segment)) || CONFIG_FILE_NAMES.has(file)) return true;
  // .config/git（git 的 XDG 配置目录）
  return segments.some((segment, index) => segment === '.config' && segments[index + 1] === 'git');
}

/** p（相对 dir 解析）是否指向配置路径：字面路径与真实路径任一命中即算（工作区内指向 .git 的链接同样拦）。 */
export function isAgentConfigPath(p: string, dir: string): boolean {
  const root = path.resolve(dir);
  const realRoot = realpathLoose(root);
  const raw = rawAbsolute(p, root);
  const literal = path.resolve(raw);
  const real = realpathLoose(raw);
  const relLiteral = lexicallyInside(literal, root) ? path.relative(root, literal) : path.relative(realRoot, literal);
  return hasConfigSegment(relLiteral) || hasConfigSegment(path.relative(realRoot, real));
}

// ─── 工具参数里的目标路径（审批的越界 / 配置路径判定用；从未截断的原始对象收集） ───

/** 工具参数里的路径类字段名（各家字段名不一；值为 file:// URI 时转成路径，其它 URL 不算）。 */
const PATH_KEY =
  /^(file_?paths?|filepaths?|paths?|notebook_?path|target_?(file|path)?|cwd|workdir|working_?dir(ectory)?|dir|directory|destination|dest|dst|source|src|old_?path|new_?path|from|to|files?|file_?name|output_?path|abs(olute)?_?path|relative_?path|uri)$/i;
/** 收集时的遍历上限（防超大参数拖慢审批；超出即视为「没收全」）。 */
const COLLECT_MAX_DEPTH = 8;
const COLLECT_MAX_NODES = 20_000;

/** 从工具参数里收集到的目标路径。complete=false：参数不是 JSON / 嵌套过深 / 节点过多，可能漏了路径。 */
export interface CollectedTargets {
  paths: string[];
  complete: boolean;
}

function asPath(value: string): string | undefined {
  const text = value.trim();
  if (text === '') return undefined;
  if (/^file:\/\//i.test(text)) {
    try {
      return fileURLToPath(text);
    } catch {
      return undefined;
    }
  }
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? undefined : text;
}

/** 从**未截断的原始参数对象**里收集路径类字段（含 ACP locations[].path、diff 的 path、paths 数组）。 */
export function collectTargets(value: unknown): CollectedTargets {
  const paths: string[] = [];
  let complete = true;
  let nodes = 0;
  const visit = (item: unknown, key: string | undefined, depth: number): void => {
    if (!complete) return;
    if ((nodes += 1) > COLLECT_MAX_NODES || depth > COLLECT_MAX_DEPTH) {
      complete = false;
      return;
    }
    if (typeof item === 'string') {
      if (key !== undefined && PATH_KEY.test(key)) {
        const target = asPath(item);
        if (target !== undefined) paths.push(target);
      }
      return;
    }
    if (Array.isArray(item)) {
      for (const child of item) visit(child, key, depth + 1);
      return;
    }
    if (typeof item === 'object' && item !== null) for (const [childKey, child] of Object.entries(item)) visit(child, childKey, depth + 1);
  };
  visit(value, undefined, 0);
  return { paths, complete };
}

/** 工具参数原文（JSON 串）→ 目标路径；非 JSON 时只认「diff <路径>」摘要，并标记没收全。 */
export function collectTargetsFromText(input: string): CollectedTargets {
  try {
    return collectTargets(JSON.parse(input));
  } catch {
    const paths: string[] = [];
    for (const match of input.matchAll(/diff (\S+)/g)) if (match[1] !== undefined) paths.push(match[1]);
    return { paths, complete: false };
  }
}
