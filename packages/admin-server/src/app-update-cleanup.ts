/**
 * 安装包善后：更新装完后，「下载」里那份 DMG 怎么处理（GET /app/update/cleanup 等接口的实现）。
 *
 * 「安装成功」只能由新版本自己判定：旧进程在 POST /app/update/install 时把安装包记进
 * `<home>/update-state.json` 的 pending 然后退出；新版本启动（createAppRouter）时 reconcile()：
 * - 当前版本 == pending.version → 装成了，按偏好 mode 处理：
 *     delete：直接删安装包（update.log 记一行）；keep：只清记录；
 *     ask：记录留着，前端 GET /app/update/cleanup 拿到 pending 后弹一次提示，用户点「删除 / 保留」走 resolve()，
 *          勾「记住选择」则同时把 mode 固化成 delete / keep，以后不再问；
 * - 当前版本 <  pending.version → 还没装上（open 模式用户尚未替换 / auto 换包回滚）：原样保留；超过 7 天视为放弃，清记录；
 * - 当前版本 >  pending.version → 已被更新的版本越过：只清记录，不动文件。
 * 偏好 mode（ask | delete | keep，默认 ask）与 pending 同存一个 JSON 文件；文件损坏 / 字段非法按空处理。
 * 删文件只删记录里的那个绝对路径，且必须位于「下载」目录里、是普通文件——不删任何别的东西。
 */
import fs from 'node:fs';
import path from 'node:path';
import { compareSemver } from './app-update';

export type InstallerCleanupMode = 'ask' | 'delete' | 'keep';
export const INSTALLER_CLEANUP_MODES: readonly InstallerCleanupMode[] = ['ask', 'delete', 'keep'];
export const DEFAULT_INSTALLER_CLEANUP_MODE: InstallerCleanupMode = 'ask';
/** 记了 pending 却一直没装上（版本号一直没追上）：超过这么久视为放弃，清掉记录。 */
export const PENDING_INSTALLER_TTL_MS = 7 * 24 * 60 * 60_000;
/** 状态文件名（放桌面家目录，与 pet-state.json / shell-state.json 并列）。 */
export const UPDATE_STATE_FILE_NAME = 'update-state.json';

export interface PendingInstaller {
  /** 安装包绝对路径（UpdateService 下载落盘的那份）。 */
  file: string;
  /** 这份安装包装的是哪个版本。 */
  version: string;
  /** 记录时的文件大小（字节；stat 不到为 null）。 */
  size: number | null;
  /** 当时走的安装方式。 */
  mode: 'auto' | 'open';
  /** 点安装的时刻（ISO）。 */
  at: string;
}

export interface InstallerCleanupStatus {
  mode: InstallerCleanupMode;
  /** 刚装成功、等用户决定去留的安装包：仅 mode=ask、版本对得上、文件还在时非 null。 */
  pending: PendingInstaller | null;
}

export type ReconcileAction = 'none' | 'deleted' | 'kept' | 'pending' | 'waiting' | 'expired' | 'superseded' | 'missing';

export interface ReconcileResult {
  action: ReconcileAction;
  pending: PendingInstaller | null;
}

export interface ResolveResult {
  action: 'delete' | 'keep';
  deleted: boolean;
  file: string | null;
  mode: InstallerCleanupMode;
}

/** 业务冲突（没有待处理的安装包）：路由映射 409。 */
export class InstallerCleanupConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallerCleanupConflictError';
  }
}

export interface InstallerCleanupOptions {
  /** 状态文件（<home>/update-state.json）。 */
  stateFile: string;
  currentVersion: string;
  /** 安装包所在目录：删除只放行这个目录里的文件。 */
  downloadsDir: string;
  /** 追加一行到这个日志（<home>/logs/update.log，与换包脚本同一份）；缺省不记。 */
  logFile?: string;
  now?: () => number;
}

export interface StateFile {
  version: 1;
  mode: InstallerCleanupMode;
  pending: PendingInstaller | null;
}

const EMPTY_STATE: StateFile = { version: 1, mode: DEFAULT_INSTALLER_CLEANUP_MODE, pending: null };

export function isInstallerCleanupMode(value: unknown): value is InstallerCleanupMode {
  return typeof value === 'string' && (INSTALLER_CLEANUP_MODES as readonly string[]).includes(value);
}

function parsePending(raw: unknown): PendingInstaller | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const file = typeof record.file === 'string' && path.isAbsolute(record.file) ? record.file : undefined;
  const version = typeof record.version === 'string' && record.version.trim() !== '' ? record.version.trim() : undefined;
  if (file === undefined || version === undefined) return null;
  return {
    file,
    version,
    size: typeof record.size === 'number' && Number.isFinite(record.size) && record.size >= 0 ? Math.floor(record.size) : null,
    mode: record.mode === 'open' ? 'open' : 'auto',
    at: typeof record.at === 'string' ? record.at : '',
  };
}

/** 读状态文件：缺失 / 损坏 / 字段非法一律按默认处理（不抛）。 */
export function readUpdateState(file: string): StateFile {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch {
    return { ...EMPTY_STATE };
  }
  if (typeof raw !== 'object' || raw === null) return { ...EMPTY_STATE };
  const record = raw as Record<string, unknown>;
  return {
    version: 1,
    mode: isInstallerCleanupMode(record.mode) ? record.mode : DEFAULT_INSTALLER_CLEANUP_MODE,
    pending: parsePending(record.pending),
  };
}

/** 写状态文件（先写临时文件再改名，半截写入不会留下损坏的 JSON）。 */
export function writeUpdateState(file: string, state: StateFile): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** target 是否位于 dir 之内（真实路径比较；任一解析失败按否）。 */
function isInsideDir(dir: string, target: string): boolean {
  let realDir: string;
  let realTarget: string;
  try {
    realDir = fs.realpathSync(dir);
    realTarget = fs.realpathSync(target);
  } catch {
    return false;
  }
  const relative = path.relative(realDir, realTarget);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function timestamp(now: number): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export class InstallerCleanup {
  private readonly now: () => number;

  constructor(private readonly options: InstallerCleanupOptions) {
    this.now = options.now ?? Date.now;
  }

  /** 当前偏好。 */
  mode(): InstallerCleanupMode {
    return readUpdateState(this.options.stateFile).mode;
  }

  /** 改偏好（不动 pending：正在等用户决定的那份仍由 resolve / 下次 reconcile 处理）。 */
  setMode(mode: InstallerCleanupMode): InstallerCleanupStatus {
    const state = readUpdateState(this.options.stateFile);
    if (state.mode !== mode) writeUpdateState(this.options.stateFile, { ...state, mode });
    return this.status();
  }

  /**
   * 安装动作发出时记下安装包（auto：换包脚本已起、本进程即将退出；open：安装盘已交给用户）。
   * 写失败不抛：善后是锦上添花，不能把安装本身搞砸。
   */
  remember(entry: { file: string; version: string; mode: 'auto' | 'open' }): void {
    try {
      let size: number | null = null;
      try {
        size = fs.statSync(entry.file).size;
      } catch {
        size = null;
      }
      const state = readUpdateState(this.options.stateFile);
      writeUpdateState(this.options.stateFile, {
        ...state,
        pending: { file: entry.file, version: entry.version, size, mode: entry.mode, at: new Date(this.now()).toISOString() },
      });
    } catch (error) {
      this.log(`记录待善后安装包失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 给前端的状态：pending 只在「装成了 + 偏好是询问 + 文件还在」时给。 */
  status(): InstallerCleanupStatus {
    const state = readUpdateState(this.options.stateFile);
    const installed = this.installedPending(state);
    return { mode: state.mode, pending: state.mode === 'ask' ? installed : null };
  }

  /**
   * 启动时跑一次（见文件头的分支说明）。永不抛：任何异常只记日志，返回 none。
   */
  reconcile(): ReconcileResult {
    try {
      return this.reconcileUnsafe();
    } catch (error) {
      this.log(`安装包善后失败：${error instanceof Error ? error.message : String(error)}`);
      return { action: 'none', pending: null };
    }
  }

  private reconcileUnsafe(): ReconcileResult {
    const state = readUpdateState(this.options.stateFile);
    const pending = state.pending;
    if (pending === null) return { action: 'none', pending: null };
    const order = compareSemver(this.options.currentVersion, pending.version);
    if (order === undefined || order > 0) {
      // 版本号读不懂 / 已被更新的版本越过：记录作废，文件不动
      this.clearPending(state);
      return { action: 'superseded', pending: null };
    }
    if (order < 0) {
      // 时刻读不懂（手改 / 损坏）也按过期：否则这条记录永远过不了期
      const at = Date.parse(pending.at);
      if (!Number.isFinite(at) || this.now() - at > PENDING_INSTALLER_TTL_MS) {
        this.clearPending(state);
        this.log(`安装包 ${pending.file}（${pending.version}）记录 7 天仍未装上或时刻无效，不再跟踪`);
        return { action: 'expired', pending: null };
      }
      return { action: 'waiting', pending };
    }
    // 装成了
    if (!fs.existsSync(pending.file)) {
      this.clearPending(state);
      return { action: 'missing', pending: null };
    }
    if (state.mode === 'delete') {
      const deleted = this.removeInstaller(pending.file);
      this.clearPending(state);
      this.log(deleted ? `已按设置自动删除安装包 ${pending.file}（${pending.version} 已安装）` : `按设置应删除安装包但未删除：${pending.file}`);
      return { action: deleted ? 'deleted' : 'kept', pending: null };
    }
    if (state.mode === 'keep') {
      this.clearPending(state);
      return { action: 'kept', pending: null };
    }
    return { action: 'pending', pending };
  }

  /**
   * 用户在提示里的决定。remember=true 同时把偏好固化（delete → 自动删除；keep → 保留），以后不再问。
   * 没有待处理的安装包（已处理 / 文件没了 / 版本对不上）抛 InstallerCleanupConflictError。
   */
  resolve(action: 'delete' | 'keep', remember = false): ResolveResult {
    const state = readUpdateState(this.options.stateFile);
    const pending = this.installedPending(state);
    if (pending === null) throw new InstallerCleanupConflictError('没有待处理的安装包');
    const mode: InstallerCleanupMode = remember ? action : state.mode;
    let deleted = false;
    if (action === 'delete') {
      deleted = this.removeInstaller(pending.file);
      this.log(deleted ? `用户选择删除安装包 ${pending.file}（${pending.version} 已安装）${remember ? '，并设为以后自动删除' : ''}` : `用户选择删除安装包但未删除：${pending.file}`);
    } else if (remember) {
      this.log(`用户选择保留安装包 ${pending.file}，并设为以后不再询问`);
    }
    writeUpdateState(this.options.stateFile, { ...state, mode, pending: null });
    return { action, deleted, file: pending.file, mode };
  }

  /** 已装成功（版本相等）且文件还在的 pending；否则 null。 */
  private installedPending(state: StateFile): PendingInstaller | null {
    const pending = state.pending;
    if (pending === null) return null;
    if (compareSemver(this.options.currentVersion, pending.version) !== 0) return null;
    if (!fs.existsSync(pending.file)) return null;
    return pending;
  }

  private clearPending(state: StateFile): void {
    writeUpdateState(this.options.stateFile, { ...state, pending: null });
  }

  /** 只删「下载」目录里的普通文件；不满足条件一律不删（返回 false）。 */
  private removeInstaller(file: string): boolean {
    try {
      if (!isInsideDir(this.options.downloadsDir, file)) {
        this.log(`拒绝删除「下载」目录之外的文件：${file}`);
        return false;
      }
      if (!fs.statSync(file).isFile()) return false;
      fs.rmSync(file);
      return true;
    } catch (error) {
      this.log(`删除安装包失败：${file}（${error instanceof Error ? error.message : String(error)}）`);
      return false;
    }
  }

  private log(line: string): void {
    const file = this.options.logFile;
    if (file === undefined) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, `[${timestamp(this.now())}] ${line}\n`, 'utf8');
    } catch {
      // 日志写不进不影响善后本身
    }
  }
}
