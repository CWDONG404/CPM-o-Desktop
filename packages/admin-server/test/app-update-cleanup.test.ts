/**
 * 安装包善后（app-update-cleanup.ts）：状态文件读写容错、remember 记录、reconcile 各分支（版本关系 × 偏好 × 文件在不在）、
 * status / setMode、resolve 的四种决定与冲突条件、只删「下载」目录里的普通文件（目录外 / 软链一律拒绝）。
 * 时间用 now 注入，全部在临时目录里跑，不碰真实 ~/Downloads。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_INSTALLER_CLEANUP_MODE,
  InstallerCleanup,
  InstallerCleanupConflictError,
  PENDING_INSTALLER_TTL_MS,
  readUpdateState,
  writeUpdateState,
  type InstallerCleanupMode,
  type PendingInstaller,
} from '../src/app-update-cleanup';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-cleanup-test-'));
  tempDirs.push(dir);
  return dir;
}

const NOW = Date.parse('2026-10-12T10:00:00+08:00');
/** 记录里的安装包版本；fixture 缺省当前版本也是它（= 装成了）。 */
const INSTALLED = '0.2.0';
const INSTALLER_NAME = 'CPM Harness-0.2.0-darwin-arm64.dmg';
const PAYLOAD = Buffer.alloc(4096, 7);
const LOG_LINE_RE = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /;

interface FixtureOptions {
  /** 当前运行版本（缺省 = 记录里的版本，即「装成了」）。 */
  currentVersion?: string;
  mode?: InstallerCleanupMode;
  /** undefined = 不写状态文件；null = 写一份没有 pending 的；对象 = 与默认 pending 合并后写入。 */
  pending?: Partial<PendingInstaller> | null;
  /** 是否真的在「下载」里放安装包（缺省放）。 */
  installer?: boolean;
  now?: () => number;
}

/** 临时目录布局：home/update-state.json（状态）、logs/update.log（日志）、Downloads/<dmg>（安装包）——日志与状态分目录，方便单独把状态目录设成只读。 */
function fixture(options: FixtureOptions = {}) {
  const root = tempDir();
  const home = path.join(root, 'home');
  const downloadsDir = path.join(root, 'Downloads');
  fs.mkdirSync(home);
  fs.mkdirSync(downloadsDir);
  const installer = path.join(downloadsDir, INSTALLER_NAME);
  if (options.installer !== false) fs.writeFileSync(installer, PAYLOAD);
  const stateFile = path.join(home, 'update-state.json');
  const logFile = path.join(root, 'logs', 'update.log');
  const pending: PendingInstaller | null =
    options.pending === undefined || options.pending === null
      ? null
      : {
          file: installer,
          version: INSTALLED,
          size: PAYLOAD.length,
          mode: 'auto',
          at: new Date(NOW - 60_000).toISOString(),
          ...options.pending,
        };
  if (options.pending !== undefined || options.mode !== undefined) {
    writeUpdateState(stateFile, { version: 1, mode: options.mode ?? DEFAULT_INSTALLER_CLEANUP_MODE, pending });
  }
  const cleanup = new InstallerCleanup({
    stateFile,
    currentVersion: options.currentVersion ?? INSTALLED,
    downloadsDir,
    logFile,
    now: options.now ?? (() => NOW),
  });
  return {
    root,
    home,
    downloadsDir,
    installer,
    stateFile,
    logFile,
    cleanup,
    pending,
    state: () => readUpdateState(stateFile),
    log: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''),
  };
}

describe('状态文件读写', () => {
  it('文件缺失 / 非 JSON / 非对象 → 一律默认（mode=ask、pending=null），不抛', () => {
    const file = path.join(tempDir(), 'update-state.json');
    const empty = { version: 1, mode: DEFAULT_INSTALLER_CLEANUP_MODE, pending: null };
    expect(readUpdateState(file)).toEqual(empty);
    for (const raw of ['{not json', '"ask"', '42', 'null', '']) {
      fs.writeFileSync(file, raw);
      expect(readUpdateState(file), raw).toEqual(empty);
    }
  });

  it('mode 非法 → 回 ask；pending 字段不全 / file 非绝对路径 → pending=null（mode 不受影响）', () => {
    const dir = tempDir();
    const file = path.join(dir, 'update-state.json');
    const good = { file: path.join(dir, 'a.dmg'), version: '0.2.0' };
    fs.writeFileSync(file, JSON.stringify({ mode: 'always', pending: good }));
    expect(readUpdateState(file)).toMatchObject({ mode: 'ask', pending: { file: good.file, version: '0.2.0' } });
    for (const pending of [
      { version: '0.2.0' },
      { file: good.file },
      { file: 'relative/a.dmg', version: '0.2.0' },
      { file: good.file, version: '   ' },
      'string',
      7,
      null,
      [],
    ]) {
      fs.writeFileSync(file, JSON.stringify({ mode: 'keep', pending }));
      expect(readUpdateState(file), JSON.stringify(pending)).toEqual({ version: 1, mode: 'keep', pending: null });
    }
  });

  it('合法记录原样读回；size 取整、非法按 null，mode 只认 open，version 去空白，at 非字符串按空串', () => {
    const dir = tempDir();
    const file = path.join(dir, 'update-state.json');
    const pending: PendingInstaller = { file: path.join(dir, 'a.dmg'), version: '0.2.0', size: 1234, mode: 'open', at: '2026-10-12T02:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify({ version: 1, mode: 'delete', pending }));
    expect(readUpdateState(file)).toEqual({ version: 1, mode: 'delete', pending });
    fs.writeFileSync(file, JSON.stringify({ mode: 'keep', pending: { ...pending, version: ' 0.2.0 ', size: 12.9, mode: 'bogus', at: 5 } }));
    expect(readUpdateState(file).pending).toEqual({ ...pending, size: 12, mode: 'auto', at: '' });
    for (const size of [-1, 'big', Number.NaN, null]) {
      fs.writeFileSync(file, JSON.stringify({ pending: { ...pending, size } }));
      expect(readUpdateState(file).pending?.size, String(size)).toBeNull();
    }
  });

  it('写入：目录不存在会建、先写 .tmp 再改名不留临时文件，读回一致', () => {
    const dir = tempDir();
    const file = path.join(dir, 'nested', 'deeper', 'update-state.json');
    const pending: PendingInstaller = { file: path.join(dir, 'a.dmg'), version: '0.3.0', size: null, mode: 'auto', at: new Date(NOW).toISOString() };
    writeUpdateState(file, { version: 1, mode: 'keep', pending });
    expect(readUpdateState(file)).toEqual({ version: 1, mode: 'keep', pending });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['update-state.json']);
    expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
    writeUpdateState(file, { version: 1, mode: 'ask', pending: null });
    expect(readUpdateState(file)).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['update-state.json']);
  });
});

describe('remember（点安装时记下安装包）', () => {
  it('记下路径 / 版本 / 安装方式 / stat 到的大小 / ISO 时刻；文件不存在 size=null；不动 mode', () => {
    const f = fixture({ mode: 'keep', pending: null });
    f.cleanup.remember({ file: f.installer, version: INSTALLED, mode: 'auto' });
    expect(f.state()).toEqual({
      version: 1,
      mode: 'keep',
      pending: { file: f.installer, version: INSTALLED, size: PAYLOAD.length, mode: 'auto', at: new Date(NOW).toISOString() },
    });
    const ghost = path.join(f.downloadsDir, 'ghost.dmg');
    f.cleanup.remember({ file: ghost, version: '0.2.1', mode: 'open' });
    expect(f.state()).toEqual({
      version: 1,
      mode: 'keep',
      pending: { file: ghost, version: '0.2.1', size: null, mode: 'open', at: new Date(NOW).toISOString() },
    });
    expect(f.log()).toBe('');
  });

  it('没有状态文件也能记（目录自动建）', () => {
    const f = fixture();
    expect(fs.existsSync(f.stateFile)).toBe(false);
    f.cleanup.remember({ file: f.installer, version: INSTALLED, mode: 'open' });
    expect(f.state().mode).toBe('ask');
    expect(f.state().pending?.file).toBe(f.installer);
  });

  it('状态文件写不进去（所在「目录」其实是个普通文件）→ 不抛，update.log 记一行', () => {
    const root = tempDir();
    const blocker = path.join(root, 'blocker');
    fs.writeFileSync(blocker, 'not a dir');
    const logFile = path.join(root, 'logs', 'update.log');
    const cleanup = new InstallerCleanup({
      stateFile: path.join(blocker, 'update-state.json'),
      currentVersion: INSTALLED,
      downloadsDir: path.join(root, 'Downloads'),
      logFile,
      now: () => NOW,
    });
    expect(() => cleanup.remember({ file: path.join(root, 'a.dmg'), version: INSTALLED, mode: 'open' })).not.toThrow();
    const lines = fs.readFileSync(logFile, 'utf8').trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LOG_LINE_RE);
    expect(lines[0]).toContain('记录待善后安装包失败：');
  });
});

describe('reconcile（新版本启动时跑一次）', () => {
  it('没有记录 → none，且不会凭空创建状态文件', () => {
    const f = fixture();
    expect(f.cleanup.reconcile()).toEqual({ action: 'none', pending: null });
    expect(fs.existsSync(f.stateFile)).toBe(false);
    expect(f.log()).toBe('');
    const withoutPending = fixture({ mode: 'delete', pending: null });
    expect(withoutPending.cleanup.reconcile()).toEqual({ action: 'none', pending: null });
    expect(fs.existsSync(withoutPending.installer)).toBe(true);
  });

  it('当前版本更高（记录已被越过）→ superseded：清记录、文件不动、偏好保留', () => {
    const f = fixture({ currentVersion: '0.3.0', mode: 'delete', pending: {} });
    expect(f.cleanup.reconcile()).toEqual({ action: 'superseded', pending: null });
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: null });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.log()).toBe('');
  });

  it('版本号读不懂（记录里的或当前的）→ 当 superseded 处理，不删文件', () => {
    const byPending = fixture({ mode: 'delete', pending: { version: 'latest' } });
    expect(byPending.cleanup.reconcile()).toEqual({ action: 'superseded', pending: null });
    expect(byPending.state().pending).toBeNull();
    expect(fs.existsSync(byPending.installer)).toBe(true);
    const byCurrent = fixture({ currentVersion: 'dev', mode: 'delete', pending: {} });
    expect(byCurrent.cleanup.reconcile()).toEqual({ action: 'superseded', pending: null });
    expect(byCurrent.state().pending).toBeNull();
    expect(fs.existsSync(byCurrent.installer)).toBe(true);
  });

  it('当前版本更低且记录还新鲜（刚好 7 天也算新鲜）→ waiting：记录原样保留、不写日志', () => {
    const f = fixture({ currentVersion: '0.1.0', mode: 'delete', pending: { at: new Date(NOW - PENDING_INSTALLER_TTL_MS).toISOString() } });
    const before = f.state();
    expect(f.cleanup.reconcile()).toEqual({ action: 'waiting', pending: before.pending });
    expect(f.state()).toEqual(before);
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.log()).toBe('');
  });

  it('当前版本更低且记录超过 7 天 → expired：清记录、update.log 记一行、文件不动', () => {
    const f = fixture({ currentVersion: '0.1.0', pending: { at: new Date(NOW - PENDING_INSTALLER_TTL_MS - 1).toISOString() } });
    expect(f.cleanup.reconcile()).toEqual({ action: 'expired', pending: null });
    expect(f.state()).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(fs.existsSync(f.installer)).toBe(true);
    const lines = f.log().trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LOG_LINE_RE);
    expect(lines[0]).toContain(`安装包 ${f.installer}（${INSTALLED}）记录 7 天仍未装上或时刻无效，不再跟踪`);
  });

  it('当前版本更低但记录的时刻读不懂（手改 / 损坏）→ 同样按 expired 清掉，不会永远 waiting', () => {
    const f = fixture({ currentVersion: '0.1.0', pending: { at: 'not-a-date' } });
    expect(f.cleanup.reconcile()).toEqual({ action: 'expired', pending: null });
    expect(f.state()).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.log()).toContain('时刻无效');
  });

  it('版本相等但文件已经没了 → missing：清记录', () => {
    const f = fixture({ pending: {}, installer: false });
    expect(f.cleanup.reconcile()).toEqual({ action: 'missing', pending: null });
    expect(f.state()).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(f.cleanup.status()).toEqual({ mode: 'ask', pending: null });
  });

  it('版本相等 + mode=ask → pending：记录保留，status().pending 给出同一份；再跑一次结论不变', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.reconcile()).toEqual({ action: 'pending', pending: f.pending });
    expect(f.state().pending).toEqual(f.pending);
    expect(f.cleanup.status()).toEqual({ mode: 'ask', pending: f.pending });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.cleanup.reconcile()).toEqual({ action: 'pending', pending: f.pending });
    expect(f.log()).toBe('');
  });

  it('版本相等 + mode=delete → 真删文件、清记录、update.log 记「自动删除」', () => {
    const f = fixture({ mode: 'delete', pending: {} });
    expect(f.cleanup.reconcile()).toEqual({ action: 'deleted', pending: null });
    expect(fs.existsSync(f.installer)).toBe(false);
    expect(fs.existsSync(f.downloadsDir)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: null });
    const lines = f.log().trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LOG_LINE_RE);
    expect(lines[0]).toContain('自动删除');
    expect(lines[0]).toContain(`${f.installer}（${INSTALLED} 已安装）`);
    expect(f.cleanup.status()).toEqual({ mode: 'delete', pending: null });
  });

  it('版本相等 + mode=keep → 清记录、文件还在、不写日志', () => {
    const f = fixture({ mode: 'keep', pending: {} });
    expect(f.cleanup.reconcile()).toEqual({ action: 'kept', pending: null });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'keep', pending: null });
    expect(f.log()).toBe('');
  });

  it('mode=delete 但记录的文件在「下载」目录之外 → 不删、action=kept、记录照清、日志「拒绝删除」', () => {
    const elsewhere = path.join(tempDir(), INSTALLER_NAME);
    fs.writeFileSync(elsewhere, PAYLOAD);
    const f = fixture({ mode: 'delete', pending: { file: elsewhere } });
    expect(f.cleanup.reconcile()).toEqual({ action: 'kept', pending: null });
    expect(fs.existsSync(elsewhere)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: null });
    expect(f.log()).toContain(`拒绝删除「下载」目录之外的文件：${elsewhere}`);
    expect(f.log()).toContain(`按设置应删除安装包但未删除：${elsewhere}`);
  });

  it('「下载」里的软链指向目录外的文件 → 拒绝删除：链接与目标都保留（按真实路径判定）；resolve 走同一道门', () => {
    const outside = path.join(tempDir(), 'real-installer.dmg');
    fs.writeFileSync(outside, PAYLOAD);
    const f = fixture({ mode: 'delete', pending: {}, installer: false });
    fs.symlinkSync(outside, f.installer);
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.cleanup.reconcile()).toEqual({ action: 'kept', pending: null });
    expect(fs.lstatSync(f.installer).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
    expect(f.log()).toContain(`拒绝删除「下载」目录之外的文件：${f.installer}`);
    writeUpdateState(f.stateFile, { version: 1, mode: 'ask', pending: f.pending });
    expect(f.cleanup.resolve('delete')).toEqual({ action: 'delete', deleted: false, file: f.installer, mode: 'ask' });
    expect(fs.lstatSync(f.installer).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('「下载」目录本身不存在 / 记录的是目录而非文件 → 不删', () => {
    const noDownloads = fixture({ mode: 'delete', pending: {} });
    fs.rmSync(noDownloads.downloadsDir, { recursive: true });
    // 文件随目录一起没了 → missing（existsSync 先挡住）
    expect(noDownloads.cleanup.reconcile()).toEqual({ action: 'missing', pending: null });
    const dirAsFile = fixture({ mode: 'delete', pending: {}, installer: false });
    fs.mkdirSync(dirAsFile.installer);
    expect(dirAsFile.cleanup.reconcile()).toEqual({ action: 'kept', pending: null });
    expect(fs.statSync(dirAsFile.installer).isDirectory()).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)('状态文件写不回去（状态目录只读）→ 不抛、返回 none、update.log 记一行、记录还在', () => {
    const f = fixture({ currentVersion: '0.3.0', pending: {} }); // superseded 分支要清记录 → 需要写状态文件
    fs.chmodSync(f.home, 0o500);
    try {
      expect(f.cleanup.reconcile()).toEqual({ action: 'none', pending: null });
    } finally {
      fs.chmodSync(f.home, 0o700);
    }
    expect(f.state().pending).toEqual(f.pending);
    expect(f.log()).toContain('安装包善后失败：');
  });
});

describe('status / setMode', () => {
  it('mode≠ask 时即使装成功、文件还在，pending 也是 null（不弹提示）；版本没追上 / 文件没了同样 null', () => {
    for (const mode of ['delete', 'keep'] as const) {
      const f = fixture({ mode, pending: {} });
      expect(f.cleanup.status()).toEqual({ mode, pending: null });
      expect(f.state().pending).toEqual(f.pending); // 只是不给前端，记录本身还在（等 reconcile 处理）
    }
    const ask = fixture({ pending: {} });
    expect(ask.cleanup.status()).toEqual({ mode: 'ask', pending: ask.pending });
    expect(fixture({ currentVersion: '0.1.0', pending: {} }).cleanup.status().pending).toBeNull();
    expect(fixture({ currentVersion: '0.3.0', pending: {} }).cleanup.status().pending).toBeNull();
    expect(fixture({ pending: {}, installer: false }).cleanup.status().pending).toBeNull();
    expect(fixture().cleanup.status()).toEqual({ mode: 'ask', pending: null });
  });

  it('setMode 持久化到状态文件（另一个实例读得到）、不动 pending、返回新状态', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.mode()).toBe('ask');
    expect(f.cleanup.setMode('delete')).toEqual({ mode: 'delete', pending: null });
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: f.pending });
    const another = new InstallerCleanup({ stateFile: f.stateFile, currentVersion: INSTALLED, downloadsDir: f.downloadsDir });
    expect(another.mode()).toBe('delete');
    expect(another.setMode('ask')).toEqual({ mode: 'ask', pending: f.pending });
    expect(f.cleanup.mode()).toBe('ask');
    expect(f.cleanup.setMode('ask')).toEqual({ mode: 'ask', pending: f.pending });
    expect(fs.existsSync(f.installer)).toBe(true);
    // 还没有状态文件时也能直接设
    const fresh = fixture();
    expect(fresh.cleanup.setMode('keep')).toEqual({ mode: 'keep', pending: null });
    expect(fresh.state()).toEqual({ version: 1, mode: 'keep', pending: null });
  });
});

describe('resolve（用户在提示里的决定）', () => {
  it('delete + 记住 → 文件删掉、mode 固化为 delete、pending 清、日志记用户选择', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.resolve('delete', true)).toEqual({ action: 'delete', deleted: true, file: f.installer, mode: 'delete' });
    expect(fs.existsSync(f.installer)).toBe(false);
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: null });
    expect(f.cleanup.status()).toEqual({ mode: 'delete', pending: null });
    const lines = f.log().trimEnd().split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(LOG_LINE_RE);
    expect(lines[0]).toContain(`用户选择删除安装包 ${f.installer}（${INSTALLED} 已安装），并设为以后自动删除`);
  });

  it('delete 不记住 → 文件删掉、pending 清，mode 仍是 ask', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.resolve('delete')).toEqual({ action: 'delete', deleted: true, file: f.installer, mode: 'ask' });
    expect(fs.existsSync(f.installer)).toBe(false);
    expect(f.state()).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(f.log()).toContain('用户选择删除安装包');
    expect(f.log()).not.toContain('以后自动删除');
  });

  it('keep + 记住 → mode=keep、文件还在、pending 清', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.resolve('keep', true)).toEqual({ action: 'keep', deleted: false, file: f.installer, mode: 'keep' });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'keep', pending: null });
    expect(f.cleanup.status()).toEqual({ mode: 'keep', pending: null });
    expect(f.log()).toContain(`用户选择保留安装包 ${f.installer}，并设为以后不再询问`);
  });

  it('keep 不记住 → mode 不变、pending 清（本次不再提示，下次更新照问）、不写日志', () => {
    const f = fixture({ pending: {} });
    expect(f.cleanup.resolve('keep')).toEqual({ action: 'keep', deleted: false, file: f.installer, mode: 'ask' });
    expect(fs.existsSync(f.installer)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'ask', pending: null });
    expect(f.cleanup.status()).toEqual({ mode: 'ask', pending: null });
    expect(f.log()).toBe('');
  });

  it('没有待处理安装包（无记录 / 版本不等 / 文件没了 / 已处理过）→ InstallerCleanupConflictError，什么都不写', () => {
    expect(() => fixture().cleanup.resolve('delete')).toThrow(InstallerCleanupConflictError);
    const older = fixture({ currentVersion: '0.1.0', pending: {} });
    expect(() => older.cleanup.resolve('delete', true)).toThrow(InstallerCleanupConflictError);
    expect(fs.existsSync(older.installer)).toBe(true);
    expect(older.state()).toEqual({ version: 1, mode: 'ask', pending: older.pending });
    expect(older.log()).toBe('');
    const newer = fixture({ currentVersion: '0.3.0', pending: {} });
    expect(() => newer.cleanup.resolve('keep')).toThrow('没有待处理的安装包');
    const gone = fixture({ pending: {}, installer: false });
    expect(() => gone.cleanup.resolve('delete')).toThrow(InstallerCleanupConflictError);
    const twice = fixture({ pending: {} });
    twice.cleanup.resolve('keep');
    expect(() => twice.cleanup.resolve('keep')).toThrow(InstallerCleanupConflictError);
  });

  it('delete 但记录的文件在「下载」目录之外 → deleted=false、文件保留、记录照清、日志「拒绝删除」', () => {
    const elsewhere = path.join(tempDir(), INSTALLER_NAME);
    fs.writeFileSync(elsewhere, PAYLOAD);
    const f = fixture({ pending: { file: elsewhere } });
    expect(f.cleanup.resolve('delete', true)).toEqual({ action: 'delete', deleted: false, file: elsewhere, mode: 'delete' });
    expect(fs.existsSync(elsewhere)).toBe(true);
    expect(f.state()).toEqual({ version: 1, mode: 'delete', pending: null });
    expect(f.log()).toContain(`拒绝删除「下载」目录之外的文件：${elsewhere}`);
    expect(f.log()).toContain(`用户选择删除安装包但未删除：${elsewhere}`);
  });
});
