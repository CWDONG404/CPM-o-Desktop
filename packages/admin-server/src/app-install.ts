/**
 * 更新安装（POST /app/update/install）与桌面动作用的系统命令封装（macOS）。
 *
 * 两种模式：
 * - open：`open <dmg>` 交给用户——Finder 挂载安装盘，用户退出本应用后把新版拖进「应用程序」覆盖；
 * - auto（仅 canAutoInstall）：
 *   hdiutil attach -nobrowse -readonly -noautoopen -plist → plutil 转 JSON 取挂载点 → 找 .app（优先同名）
 *   → ditto 拷到目标同目录的隐藏临时目录 → 对拷出来的包做 codesign --verify --deep --strict
 *   + 新旧包 TeamIdentifier / Identifier 比对（从 codesign -dv 输出读，不写死）→ hdiutil detach
 *   → 在 $TMPDIR 写换包脚本（等服务进程/壳都退出 → 旧包改名备份 → 新包就位 → 删备份；失败回滚并打开旧包
 *   → open 新包；新旧包的 open 都经 relaunch 用 `env -i` 干净环境，不把本进程的环境带给新应用；
 *   日志 home/logs/update.log）→ detached 启动脚本 → 调用方随后 exit(0)。
 *   任一步失败抛错，调用方回落 open 模式并把原因带给前端。
 *
 * 文件名归一（产品更名 CPM Harness → CPM-o Desktop 的收口）：换包是**老版本的代码**在执行，
 * 老代码做的是 `mv 新包 → 旧路径`，所以光改 productName，存量用户升级后磁盘上还叫旧名
 * （窗口标题 / 关于页已是新名，只有 Finder/Dock 名旧）。这里改成：期望名取**新包自身的 bundle 名**
 * （DMG 里那个 .app 的名字，不写死任何字符串——下一轮再改名也自动跟上），与当前 .app 的 basename
 * 不一致时就装到同目录的期望名下，旧包随备份目录一起删掉、`open` 新路径。
 * 身份仍由 TeamIdentifier / Identifier 比对把关，文件名只是外观，不承担任何安全职责。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: { input?: string; timeoutMs?: number },
) => Promise<CommandResult>;

/** 默认命令执行器：参数数组直传（不经 shell），超时 SIGKILL，spawn 失败折叠为 code=-1。 */
export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const child = spawn(command, [...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    const timer =
      options.timeoutMs !== undefined ? setTimeout(() => child.kill('SIGKILL'), options.timeoutMs) : undefined;
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      stderr += error.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
  });

/** detached 起一个脚本并与本进程脱钩（本进程退出后脚本继续跑）。 */
export function spawnDetachedScript(script: string): void {
  const child = spawn('/bin/bash', [script], { detached: true, stdio: 'ignore' });
  child.unref();
}

/** 命令失败的一行摘要（stderr 优先，截断）。 */
function brief(result: CommandResult): string {
  const text = (result.stderr.trim() || result.stdout.trim() || `退出码 ${result.code}`).replace(/\s+/g, ' ');
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}

export class InstallStepError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InstallStepError';
  }
}

/** codesign -dv 输出里的签名身份（TeamIdentifier=not set 视为无）。 */
export interface SigningIdentity {
  teamId: string | undefined;
  identifier: string | undefined;
}

export function parseCodesignDisplay(output: string): SigningIdentity {
  const team = /^TeamIdentifier=(.+)$/m.exec(output)?.[1]?.trim();
  const identifier = /^Identifier=(.+)$/m.exec(output)?.[1]?.trim();
  return {
    teamId: team !== undefined && team !== '' && team.toLowerCase() !== 'not set' ? team : undefined,
    identifier: identifier !== undefined && identifier !== '' ? identifier : undefined,
  };
}

/** hdiutil attach -plist 输出（经 plutil 转 JSON）里的挂载点。 */
export function parseMountPoints(json: unknown): string[] {
  if (typeof json !== 'object' || json === null) return [];
  const entities = (json as Record<string, unknown>)['system-entities'];
  if (!Array.isArray(entities)) return [];
  return entities
    .map((entity) => (typeof entity === 'object' && entity !== null ? (entity as Record<string, unknown>)['mount-point'] : undefined))
    .filter((value): value is string => typeof value === 'string' && value !== '');
}

/**
 * 挂载根下的 .app：优先与当前应用同名，否则第一个。
 * 回退分支是产品改名后老客户端仍能升级的唯一依靠（DMG 里只有一个 .app），不要收紧。
 */
export function pickAppBundle(entries: readonly string[], preferredName: string): string | undefined {
  const apps = entries.filter((name) => name.endsWith('.app'));
  return apps.find((name) => name === preferredName) ?? apps[0];
}

/** bash 单引号转义（脚本里嵌路径用；路径可含空格/引号）。 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface SwapScriptInput {
  logFile: string;
  /** 当前 .app 的路径（换包前要挪开的那一个）。 */
  target: string;
  /**
   * 新包最终就位的路径。与 target 相同 = 原地换包（历来的行为）；
   * 不同 = 文件名归一（新包按自己的 bundle 名装到同目录，旧包随备份目录删掉）。缺省 = target。
   */
  finalTarget?: string;
  stagedApp: string;
  stagingDir: string;
  /** 换包前要它们全部退出的进程（服务进程 / 壳）。 */
  waitPids: readonly number[];
  version: string;
  /** 重新打开应用用的 open 可执行文件（缺省 /usr/bin/open；测试注入假 open，免得真去拉起夹具里的假 .app）。 */
  openCommand?: string;
}

/** 重新打开时交给 open 的干净 PATH（与访达拉起的 GUI 进程一致）。 */
export const RELAUNCH_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';

/** 换包脚本（纯文本生成，便于单测）。 */
export function buildSwapScript(input: SwapScriptInput): string {
  const finalTarget = input.finalTarget ?? input.target;
  return `#!/bin/bash
# CPM-o Desktop 自动更新换包脚本（sidecar 生成，执行完自删）
set -u
LOG=${shellQuote(input.logFile)}
TARGET=${shellQuote(input.target)}
FINAL=${shellQuote(finalTarget)}
STAGED=${shellQuote(input.stagedApp)}
STAGING_DIR=${shellQuote(input.stagingDir)}
BACKUP="$STAGING_DIR/previous.app"
# 归一时 FINAL 位置上原有的东西（若有）先挪到这里，失败回滚时原样放回
OCCUPIED="$STAGING_DIR/occupied.app"
OCCUPIED_MOVED=0
WAIT_PIDS=${shellQuote(input.waitPids.filter((pid) => Number.isInteger(pid) && pid > 0).join(' '))}
VERSION=${shellQuote(input.version)}
OPEN_BIN=${shellQuote(input.openCommand ?? '/usr/bin/open')}
log() { printf '[%s] %s\\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG" 2>/dev/null; }
any_alive() { for pid in $WAIT_PIDS; do kill -0 "$pid" 2>/dev/null && return 0; done; return 1; }
# 用干净环境重新打开（等同于用户在访达里打开）：本脚本由旧 sidecar 拉起、继承了它的整套环境
# （CPM_WEB_DIST / CPM_CALCULATE_PYTHON / PATH 里旧包的目录…），open 会把调用方环境交给新应用；
# 文件名归一后旧包已删，新应用照单全收就会去旧路径找界面文件（0.2.52 → 0.2.53 真机事故）。
relaunch() {
  /usr/bin/env -i HOME="\${HOME:-}" USER="\${USER:-}" LOGNAME="\${LOGNAME:-}" TMPDIR="\${TMPDIR:-/tmp}" LANG="\${LANG:-}" PATH=${RELAUNCH_PATH} "$OPEN_BIN" "$1"
}
rollback() {
  if [ "$OCCUPIED_MOVED" = 1 ] && ! mv "$OCCUPIED" "$FINAL"; then log "目标路径原有内容恢复失败：留在 $OCCUPIED"; fi
  if ! mv "$BACKUP" "$TARGET"; then log "回滚失败：旧包留在 $BACKUP"; fi
  relaunch "$TARGET" || log "open 旧包失败"
  rm -f "$0"
}
log "开始更新到 \${VERSION}：等待进程 $WAIT_PIDS 退出"
for _ in $(seq 1 300); do
  if ! any_alive; then break; fi
  sleep 0.1
done
if any_alive; then log "30 秒内进程未全部退出，继续换包"; fi
if ! mv "$TARGET" "$BACKUP"; then
  log "旧包改名备份失败，放弃更新"
  rm -rf "$STAGING_DIR"
  relaunch "$TARGET" || log "open 旧包失败"
  rm -f "$0"
  exit 1
fi
if [ "$FINAL" != "$TARGET" ] && [ -e "$FINAL" ]; then
  if ! mv "$FINAL" "$OCCUPIED"; then
    log "目标路径已被占用且挪不开：$FINAL，回滚到旧包"
    rollback
    exit 1
  fi
  OCCUPIED_MOVED=1
  log "目标路径原有内容已挪开：$FINAL"
fi
if ! mv "$STAGED" "$FINAL"; then
  log "新包就位失败，回滚到旧包"
  rollback
  exit 1
fi
xattr -dr com.apple.quarantine "$FINAL" >/dev/null 2>&1 || true
if [ "$FINAL" != "$TARGET" ]; then log "应用文件名已归一：$TARGET → $FINAL"; fi
if ! rm -rf "$STAGING_DIR"; then log "删除备份失败：$STAGING_DIR"; fi
log "换包完成，重新打开 $FINAL"
relaunch "$FINAL" || log "open 新包失败"
rm -f "$0"
exit 0
`;
}

export interface AutoInstallInput {
  dmg: string;
  version: string;
  /** 当前运行的 .app（CPM_DESKTOP_APP）。 */
  appPath: string;
  logsDir: string;
  /** 换包前要等待退出的进程（缺省只等本进程）。 */
  waitPids?: readonly number[];
  tmpDir?: string;
  run?: CommandRunner;
  now?: () => number;
}

async function detach(run: CommandRunner, mountPoint: string): Promise<void> {
  const first = await run('hdiutil', ['detach', mountPoint], { timeoutMs: 30_000 });
  if (first.code !== 0) await run('hdiutil', ['detach', '-force', mountPoint], { timeoutMs: 30_000 });
}

/**
 * 自动安装的前半程（挂载 → 拷贝 → 验签 → 卸载 → 写换包脚本），返回脚本路径。
 * 换包本身在本进程退出后由脚本完成；这里任一步失败抛 InstallStepError（已清理临时目录）。
 */
export async function prepareAutoInstall(
  input: AutoInstallInput,
): Promise<{ script: string; stagedApp: string; finalTarget: string }> {
  const run = input.run ?? runCommand;
  const now = input.now ?? Date.now;
  const target = path.resolve(input.appPath);
  const parent = path.dirname(target);
  const appName = path.basename(target);

  const attach = await run('hdiutil', ['attach', '-nobrowse', '-readonly', '-noautoopen', '-plist', input.dmg], {
    timeoutMs: 180_000,
  });
  if (attach.code !== 0) throw new InstallStepError(`挂载安装包失败：${brief(attach)}`);
  const converted = await run('plutil', ['-convert', 'json', '-o', '-', '-'], { input: attach.stdout, timeoutMs: 15_000 });
  let mountPoints: string[] = [];
  try {
    mountPoints = converted.code === 0 ? parseMountPoints(JSON.parse(converted.stdout) as unknown) : [];
  } catch {
    mountPoints = [];
  }
  const mountPoint = mountPoints[0];
  if (mountPoint === undefined) throw new InstallStepError('挂载安装包后找不到挂载点（hdiutil 输出无法解析）');

  let stagingDir: string | undefined;
  try {
    const entries = fs.readdirSync(mountPoint);
    const bundleName = pickAppBundle(entries, appName);
    if (bundleName === undefined) throw new InstallStepError(`安装包里没有 .app（挂载点 ${mountPoint}）`);
    const sourceApp = path.join(mountPoint, bundleName);
    // 期望名 = 新包自身的 bundle 名（不写死任何产品名）：与当前 .app 同名就原地换，不同名则归一到同目录的新名
    const finalTarget = path.join(parent, bundleName);

    // 拷到目标同目录（同卷 → 换包是原子 rename）；隐藏目录名防 Finder 里露出半成品
    stagingDir = fs.mkdtempSync(path.join(parent, '.cpmo-desktop-update-'));
    const stagedApp = path.join(stagingDir, bundleName);
    const copied = await run('ditto', [sourceApp, stagedApp], { timeoutMs: 600_000 });
    if (copied.code !== 0) throw new InstallStepError(`拷贝新版本失败：${brief(copied)}`);

    // 验签对象是「将要就位的那一份」：同时覆盖来源可信与拷贝完整
    const verified = await run('codesign', ['--verify', '--deep', '--strict', stagedApp], { timeoutMs: 300_000 });
    if (verified.code !== 0) throw new InstallStepError(`新版本签名校验失败：${brief(verified)}`);
    const incoming = await run('codesign', ['-dv', '--verbose=2', stagedApp], { timeoutMs: 60_000 });
    const installed = await run('codesign', ['-dv', '--verbose=2', target], { timeoutMs: 60_000 });
    const next = parseCodesignDisplay(`${incoming.stderr}\n${incoming.stdout}`);
    const current = parseCodesignDisplay(`${installed.stderr}\n${installed.stdout}`);
    if (current.teamId === undefined) {
      throw new InstallStepError('当前应用没有开发者团队签名（TeamIdentifier 为空），无法确认新包来源');
    }
    if (next.teamId !== current.teamId) {
      throw new InstallStepError(`新包签名团队不一致：当前 ${current.teamId}，新包 ${next.teamId ?? '未签名'}`);
    }
    if (current.identifier !== undefined && next.identifier !== current.identifier) {
      throw new InstallStepError(`新包标识不一致：当前 ${current.identifier}，新包 ${next.identifier ?? '无'}`);
    }

    await detach(run, mountPoint);

    const scriptDir = input.tmpDir ?? os.tmpdir();
    const script = path.join(scriptDir, `cpmo-desktop-update-${now()}.sh`);
    fs.mkdirSync(input.logsDir, { recursive: true });
    fs.writeFileSync(
      script,
      buildSwapScript({
        logFile: path.join(input.logsDir, 'update.log'),
        target,
        finalTarget,
        stagedApp,
        stagingDir,
        waitPids: input.waitPids ?? [process.pid],
        version: input.version,
      }),
      { mode: 0o700 },
    );
    return { script, stagedApp, finalTarget };
  } catch (error) {
    await detach(run, mountPoint).catch(() => undefined);
    if (stagingDir !== undefined) fs.rmSync(stagingDir, { recursive: true, force: true });
    if (error instanceof InstallStepError) throw error;
    throw new InstallStepError(`自动安装失败：${error instanceof Error ? error.message : String(error)}`);
  }
}
