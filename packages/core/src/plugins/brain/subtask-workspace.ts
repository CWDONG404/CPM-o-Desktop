/**
 * 子任务工作区（run_subtask）：子任务在父任务工作区下的 subtasks/<childId>/ 里工作（执行器的工作区别名）——
 * 父任务的 file_read 直接读得到产物，并行的子任务各占一个目录、互不踩文件；子任务里起的 run_agent 会话，
 * 父任务按 session_id 续接时 cwd 与首次运行一致（brain 记下会话的工作目录、续接时换成相对本任务工作区的 workdir）。
 *
 * 这里只放纯工具：产物清单（异步遍历、有界，不跟随符号链接）与结果里那一行的措辞、续接时的 workdir 换算。
 */
import { promises as fs, readdirSync } from 'node:fs';
import path from 'node:path';

/** 父任务工作区里放子任务目录的子目录名。 */
export const SUBTASKS_DIR = 'subtasks';
/** 结果里最多列出的产物文件数。 */
const ARTIFACT_LIST_MAX = 12;
/** 最多扫描的目录项（大目录树——依赖、克隆下来的仓库——不能拖慢父任务的这一轮）。 */
const ARTIFACT_SCAN_MAX = 500;
/** 不往里列的依赖 / 缓存目录（隐藏项另外整体跳过：.git、.cpm-agent 运行日志、.claude 配置等）。 */
const SKIPPED_DIRS = new Set(['node_modules', '__pycache__', 'venv']);

export interface ArtifactListing {
  /** 相对父任务工作区的路径（如 subtasks/task_ab12/report.md），按目录序、最多 ARTIFACT_LIST_MAX 个。 */
  files: string[];
  /** 扫到的普通文件总数（扫描到上限即停，可能偏少——见 truncated）。 */
  total: number;
  /** 目录项超过扫描上限，没扫完。 */
  truncated: boolean;
}

/**
 * 列出 root 下的产物文件（root = 子任务工作区的绝对路径，prefix = 它相对父任务工作区的路径）。
 * 只列普通文件；隐藏项、依赖 / 缓存目录跳过；符号链接不跟随也不列。读不到的目录静默跳过。
 */
export async function listWorkspaceArtifacts(root: string, prefix: string): Promise<ArtifactListing> {
  const files: string[] = [];
  let total = 0;
  let scanned = 0;
  let truncated = false;
  const queue: string[] = [''];
  while (queue.length > 0 && !truncated) {
    const rel = queue.shift()!;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = await fs.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      scanned += 1;
      if (scanned > ARTIFACT_SCAN_MAX) {
        truncated = true;
        break;
      }
      if (entry.name.startsWith('.')) continue;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) queue.push(childRel);
        continue;
      }
      if (!entry.isFile()) continue; // 符号链接 / 设备文件等不列
      total += 1;
      if (files.length < ARTIFACT_LIST_MAX) files.push(prefix === '' ? childRel : `${prefix}/${childRel}`);
    }
  }
  return { files, total, truncated };
}

/**
 * listWorkspaceArtifacts 的同步版（同样有界：≤ARTIFACT_SCAN_MAX 项、≤ARTIFACT_LIST_MAX 个文件、不跟随符号链接）。
 * 任务启动路径用：首轮模型请求必须在 delegate 调用栈里同步发出（追加指令 / 取消的时序都以此为前提），
 * 不能为了列目录插一个 await；小目录的同步 readdir 是微秒级。
 */
export function listWorkspaceArtifactsSync(root: string, prefix: string): ArtifactListing {
  const files: string[] = [];
  let total = 0;
  let scanned = 0;
  let truncated = false;
  const queue: string[] = [''];
  while (queue.length > 0 && !truncated) {
    const rel = queue.shift()!;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      scanned += 1;
      if (scanned > ARTIFACT_SCAN_MAX) {
        truncated = true;
        break;
      }
      if (entry.name.startsWith('.')) continue;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRS.has(entry.name)) queue.push(childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      total += 1;
      if (files.length < ARTIFACT_LIST_MAX) files.push(prefix === '' ? childRel : `${prefix}/${childRel}`);
    }
  }
  return { files, total, truncated };
}

/**
 * 任务正文尾注：本任务工作区里已有的文件（会话共享工作区——同一会话前面任务的产物）。没有文件回空串。
 * 路径相对工作区（file_read / open_path 直接可用）；只列到上限、注明总数。
 */
export function workspaceFilesNote(listing: ArtifactListing): string {
  if (listing.files.length === 0) return '';
  const more = listing.total > listing.files.length || listing.truncated;
  const count = listing.truncated ? `至少 ${listing.total} 个` : `共 ${listing.total} 个`;
  return (
    `[工作区已有文件]（同一会话前面任务的产物，路径相对工作区，file_read / open_path 直接可用；用户说「刚才那个 / 打开它」多半指这些）：\n` +
    `${listing.files.join('、')}${more ? ' 等' : ''}（${count}）`
  );
}

/** 结果里的产物行（没有产物回空串）。 */
export function artifactsLine(listing: ArtifactListing): string {
  if (listing.files.length === 0) return '';
  const more = listing.total > listing.files.length || listing.truncated;
  const count = listing.truncated ? `至少 ${listing.total} 个文件` : `共 ${listing.total} 个文件`;
  return `产物（路径相对本任务工作区，file_read 可直接读）：${listing.files.join('、')}${more ? ' 等' : ''}（${count}）`;
}

/**
 * 续接 run_agent 会话时的 workdir：会话首次运行的工作目录（绝对路径）换算成相对本任务工作区的路径。
 * 不在本任务工作区之内（别的任务开的会话）回 undefined——这时没法保证 cwd 一致，照模型给的参数办。
 */
export function resumeWorkdir(workspace: string, sessionDir: string): string | undefined {
  const rel = path.relative(workspace, sessionDir);
  if (rel === '') return '.';
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  return rel;
}
