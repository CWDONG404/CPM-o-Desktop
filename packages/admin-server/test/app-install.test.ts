/**
 * 更新安装（app-info.ts evaluateAutoInstall + app-install.ts）：
 * canAutoInstall 前置判断、codesign/hdiutil 输出解析、换包脚本（bash -n 语法 + 假 open 真跑一遍换包）、
 * prepareAutoInstall 用假命令执行器走通/签名团队不一致回落。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateAutoInstall } from '../src/app-info';
import {
  InstallStepError,
  RELAUNCH_PATH,
  buildSwapScript,
  parseCodesignDisplay,
  parseMountPoints,
  pickAppBundle,
  prepareAutoInstall,
  shellQuote,
  type CommandRunner,
} from '../src/app-install';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-install-test-'));
  tempDirs.push(dir);
  return dir;
}

describe('canAutoInstall 前置判断', () => {
  const base = { desktop: true, platform: 'darwin', appPath: '/Applications/CPM Harness.app', writable: () => true, isDirectory: () => true };

  it('条件齐全 → 可自动安装', () => {
    expect(evaluateAutoInstall(base)).toEqual({ canAutoInstall: true });
  });

  it('逐条不满足给出原因', () => {
    expect(evaluateAutoInstall({ ...base, desktop: false }).reason).toContain('源码运行');
    expect(evaluateAutoInstall({ ...base, platform: 'linux' }).reason).toContain('macOS');
    expect(evaluateAutoInstall({ ...base, appPath: null }).reason).toContain('CPM_DESKTOP_APP');
    expect(evaluateAutoInstall({ ...base, appPath: '/Applications/CPM Harness' }).reason).toContain('.app');
    expect(evaluateAutoInstall({ ...base, appPath: '/Volumes/CPM Harness/CPM Harness.app' }).reason).toContain('安装盘');
    expect(
      evaluateAutoInstall({ ...base, appPath: '/private/var/folders/x/T/AppTranslocation/ABC/d/CPM Harness.app' }).reason,
    ).toContain('App Translocation');
    expect(evaluateAutoInstall({ ...base, isDirectory: () => false }).reason).toContain('找不到');
    expect(evaluateAutoInstall({ ...base, writable: (target) => target !== '/Applications' }).reason).toContain('/Applications');
    expect(evaluateAutoInstall({ ...base, writable: (target) => target === '/Applications' }).reason).toContain('CPM Harness.app');
    for (const verdict of [evaluateAutoInstall({ ...base, desktop: false }), evaluateAutoInstall({ ...base, appPath: null })]) {
      expect(verdict.canAutoInstall).toBe(false);
    }
  });

  it('每条原因都带机器码（前端按码渲染）；Linux / Windows = platform-unsupported', () => {
    expect(evaluateAutoInstall({ ...base, desktop: false }).code).toBe('source-run');
    expect(evaluateAutoInstall({ ...base, platform: 'linux' }).code).toBe('platform-unsupported');
    expect(evaluateAutoInstall({ ...base, platform: 'win32' }).code).toBe('platform-unsupported');
    expect(evaluateAutoInstall({ ...base, appPath: null }).code).toBe('app-path-missing');
    expect(evaluateAutoInstall({ ...base, appPath: '/Applications/CPM Harness' }).code).toBe('not-app-bundle');
    expect(evaluateAutoInstall({ ...base, appPath: '/Volumes/CPM Harness/CPM Harness.app' }).code).toBe('on-install-volume');
    expect(evaluateAutoInstall({ ...base, appPath: '/private/var/folders/x/T/AppTranslocation/ABC/d/CPM Harness.app' }).code).toBe('translocated');
    expect(evaluateAutoInstall({ ...base, isDirectory: () => false }).code).toBe('bundle-missing');
    expect(evaluateAutoInstall({ ...base, writable: () => false }).code).toBe('not-writable');
    expect(evaluateAutoInstall(base).code).toBeUndefined();
  });

  it('真实文件系统：临时目录里的 .app 可写即可自动安装', () => {
    const dir = tempDir();
    const app = path.join(dir, 'CPM Harness.app');
    fs.mkdirSync(app);
    expect(evaluateAutoInstall({ desktop: true, platform: 'darwin', appPath: app })).toEqual({ canAutoInstall: true });
  });
});

describe('系统命令输出解析', () => {
  it('codesign -dv：TeamIdentifier / Identifier；not set 视为无', () => {
    const signed = 'Executable=/A.app/Contents/MacOS/a\nIdentifier=cn.modelbest.cpm-harness\nFormat=app bundle\nTeamIdentifier=TEAMID1234\n';
    expect(parseCodesignDisplay(signed)).toEqual({ teamId: 'TEAMID1234', identifier: 'cn.modelbest.cpm-harness' });
    expect(parseCodesignDisplay('Identifier=x\nSignature=adhoc\nTeamIdentifier=not set\n')).toEqual({ teamId: undefined, identifier: 'x' });
    expect(parseCodesignDisplay('')).toEqual({ teamId: undefined, identifier: undefined });
  });

  it('hdiutil attach -plist（plutil 转 JSON）→ 挂载点', () => {
    const json = {
      'system-entities': [
        { 'content-hint': 'GUID_partition_scheme', 'dev-entry': '/dev/disk9' },
        { 'content-hint': 'Apple_HFS', 'dev-entry': '/dev/disk9s1', 'mount-point': '/Volumes/CPM Harness' },
      ],
    };
    expect(parseMountPoints(json)).toEqual(['/Volumes/CPM Harness']);
    expect(parseMountPoints({})).toEqual([]);
    expect(parseMountPoints(null)).toEqual([]);
  });

  it('挂载根下优先同名 .app', () => {
    expect(pickAppBundle(['Applications', 'Other.app', 'CPM Harness.app'], 'CPM Harness.app')).toBe('CPM Harness.app');
    expect(pickAppBundle(['Applications', 'Renamed.app'], 'CPM Harness.app')).toBe('Renamed.app');
    expect(pickAppBundle(['Applications', '.background'], 'CPM Harness.app')).toBeUndefined();
  });

  it('shellQuote 能扛空格与单引号', () => {
    const out = spawnSync('/bin/bash', ['-c', `printf %s ${shellQuote("/tmp/a b/it's.app")}`], { encoding: 'utf8' });
    expect(out.stdout).toBe("/tmp/a b/it's.app");
  });
});

function writeFakeBin(dir: string, name: string, script: string): void {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/bash\n${script}\n`, { mode: 0o755 });
}

describe('换包脚本', () => {
  it('bash -n 语法正确', () => {
    const script = buildSwapScript({
      logFile: "/tmp/it's log/update.log",
      target: '/Applications/CPM Harness.app',
      stagedApp: '/Applications/.cpmo-desktop-update-x/CPM Harness.app',
      stagingDir: '/Applications/.cpmo-desktop-update-x',
      waitPids: [123, 456],
      version: '0.1.1',
    });
    const result = spawnSync('/bin/bash', ['-n'], { input: script, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(script).toContain("WAIT_PIDS='123 456'");
  });

  it('成功与两条回滚路径的 open 全部走 relaunch（env -i 干净环境 + 缺省 /usr/bin/open），没有裸 open', () => {
    const script = buildSwapScript({
      logFile: '/tmp/update.log',
      target: '/Applications/CPM Harness.app',
      finalTarget: '/Applications/CPM-o Desktop.app',
      stagedApp: '/Applications/.cpmo-desktop-update-x/CPM-o Desktop.app',
      stagingDir: '/Applications/.cpmo-desktop-update-x',
      waitPids: [1],
      version: '0.2.54',
    });
    const code = script
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/(^|[\s;&|])open\s+"/m);
    expect(code.match(/relaunch "\$(TARGET|FINAL)"/g)).toEqual(['relaunch "$TARGET"', 'relaunch "$TARGET"', 'relaunch "$FINAL"']);
    expect(script).toContain("OPEN_BIN='/usr/bin/open'");
    expect(script).toContain(
      `/usr/bin/env -i HOME="\${HOME:-}" USER="\${USER:-}" LOGNAME="\${LOGNAME:-}" TMPDIR="\${TMPDIR:-/tmp}" LANG="\${LANG:-}" PATH=${RELAUNCH_PATH} "$OPEN_BIN" "$1"`,
    );
  });

  it('真跑：等进程退出 → 旧包备份 → 新包就位 → 删备份 → open 新包（假 open 记录调用）', async () => {
    const root = tempDir();
    const apps = path.join(root, 'Applications dir');
    const target = path.join(apps, 'CPM Harness.app');
    const stagingDir = path.join(apps, '.cpmo-desktop-update-1');
    const stagedApp = path.join(stagingDir, 'CPM Harness.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'version.txt'), 'old');
    fs.mkdirSync(path.join(stagedApp, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(stagedApp, 'Contents', 'version.txt'), 'new');
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const openLog = path.join(root, 'open.log');
    const openEnv = path.join(root, 'open.env');
    writeFakeBin(bin, 'open', `echo "$@" >> ${shellQuote(openLog)}; env > ${shellQuote(openEnv)}`);
    writeFakeBin(bin, 'xattr', 'exit 0');
    const logFile = path.join(root, 'logs', 'update.log');
    fs.mkdirSync(path.dirname(logFile));
    // 一个活 0.4s 的「sidecar」：脚本必须等它退出才换包。经 bash 后台起、父进程立刻退出 →
    // 被 launchd 收养并及时回收（若是本进程的直接子进程，spawnSync 阻塞期间没人回收，僵尸会让 kill -0 一直成功）
    const sleeperPid = Number(
      spawnSync('/bin/bash', ['-c', 'sleep 0.4 >/dev/null 2>&1 </dev/null & echo $!'], { encoding: 'utf8' }).stdout.trim(),
    );
    expect(sleeperPid).toBeGreaterThan(0);
    const script = path.join(root, 'swap.sh');
    fs.writeFileSync(
      script,
      buildSwapScript({
        logFile,
        target,
        stagedApp,
        stagingDir,
        waitPids: [sleeperPid],
        version: '0.1.1',
        openCommand: path.join(bin, 'open'),
      }),
      { mode: 0o700 },
    );
    const startedAt = Date.now();
    // 脚本由旧 sidecar 拉起，继承它的整套环境（旧包的界面目录 / Python / runtime/bin）
    const inherited = {
      ...process.env,
      PATH: `${bin}:/usr/bin:/bin:/Applications/CPM Harness.app/Contents/Resources/app/runtime/bin`,
      CPM_WEB_DIST: '/Applications/CPM Harness.app/Contents/Resources/app/apps/admin-web/dist',
      CPM_CALCULATE_PYTHON: '/Applications/CPM Harness.app/Contents/Resources/app/runtime/python/bin/python3',
      CPMO_HOME: '/Users/someone/.cpm-harness',
      HOME: '/Users/someone',
      LANG: 'zh_CN.UTF-8',
    };
    const result = spawnSync('/bin/bash', [script], { env: inherited, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
    expect(fs.readFileSync(path.join(target, 'Contents', 'version.txt'), 'utf8')).toBe('new');
    expect(fs.existsSync(stagingDir)).toBe(false);
    expect(fs.existsSync(script)).toBe(false); // 执行完自删
    expect(fs.readFileSync(openLog, 'utf8').trim()).toBe(target);
    expect(fs.readFileSync(logFile, 'utf8')).toContain('换包完成');
    // open 拿到的是干净环境（等同于访达打开）：旧 sidecar 的产品变量一个都不带过去，PATH 是系统缺省
    const seen = Object.fromEntries(
      fs
        .readFileSync(openEnv, 'utf8')
        .split('\n')
        .filter((line) => line.includes('='))
        .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
    );
    expect(Object.keys(seen).filter((name) => /^CPM/.test(name))).toEqual([]);
    expect(seen.PATH).toBe(RELAUNCH_PATH);
    expect(seen.HOME).toBe('/Users/someone');
    expect(seen.LANG).toBe('zh_CN.UTF-8');
  });

  it('新包缺失（mv 失败）→ 回滚旧包并打开旧包，退出码非 0', () => {
    const root = tempDir();
    const target = path.join(root, 'CPM Harness.app');
    const stagingDir = path.join(root, '.cpmo-desktop-update-2');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'version.txt'), 'old');
    fs.mkdirSync(stagingDir);
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const openLog = path.join(root, 'open.log');
    writeFakeBin(bin, 'open', `echo "$@" >> ${shellQuote(openLog)}`);
    const script = path.join(root, 'swap.sh');
    fs.writeFileSync(
      script,
      buildSwapScript({
        logFile: path.join(root, 'update.log'),
        target,
        stagedApp: path.join(stagingDir, 'missing.app'),
        stagingDir,
        waitPids: [],
        version: '0.1.1',
        openCommand: path.join(bin, 'open'),
      }),
    );
    const result = spawnSync('/bin/bash', [script], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(fs.readFileSync(path.join(target, 'Contents', 'version.txt'), 'utf8')).toBe('old');
    expect(fs.readFileSync(openLog, 'utf8').trim()).toBe(target);
    expect(fs.readFileSync(path.join(root, 'update.log'), 'utf8')).toContain('回滚');
  });
});

/**
 * 文件名归一（FINAL ≠ TARGET）：产品更名后，老版本的换包代码只会 `mv 新包 → 旧路径`，
 * 存量用户磁盘上的 .app 永远停在旧名。本组钉住「装到新名 + 删旧包 + 打开新路径」，以及两条回滚路径。
 */
describe('换包脚本 · 文件名归一', () => {
  /** 建一套旧包 + 暂存新包 + 假 open/xattr 的夹具，返回跑脚本要用的句柄。 */
  function fixture(options: { stage: boolean }) {
    const root = tempDir();
    const apps = path.join(root, 'Applications dir');
    const target = path.join(apps, 'CPM Harness.app');
    const finalTarget = path.join(apps, 'CPM-o Desktop.app');
    const stagingDir = path.join(apps, '.cpmo-desktop-update-n');
    const stagedApp = path.join(stagingDir, 'CPM-o Desktop.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(target, 'Contents', 'version.txt'), 'old');
    fs.mkdirSync(stagingDir, { recursive: true });
    if (options.stage) {
      fs.mkdirSync(path.join(stagedApp, 'Contents'), { recursive: true });
      fs.writeFileSync(path.join(stagedApp, 'Contents', 'version.txt'), 'new');
    }
    const bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    const openLog = path.join(root, 'open.log');
    writeFakeBin(bin, 'open', `echo "$@" >> ${shellQuote(openLog)}`);
    writeFakeBin(bin, 'xattr', 'exit 0');
    const logFile = path.join(root, 'update.log');
    const script = path.join(root, 'swap.sh');
    fs.writeFileSync(
      script,
      buildSwapScript({
        logFile,
        target,
        finalTarget,
        stagedApp,
        stagingDir,
        waitPids: [],
        version: '0.2.52',
        openCommand: path.join(bin, 'open'),
      }),
      { mode: 0o700 },
    );
    const run = (): ReturnType<typeof spawnSync> =>
      spawnSync('/bin/bash', [script], { env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
    const version = (app: string): string => fs.readFileSync(path.join(app, 'Contents', 'version.txt'), 'utf8');
    return { root, apps, target, finalTarget, stagingDir, stagedApp, openLog, logFile, run, version };
  }

  it('异名：新包装到同目录的新名、旧包删掉、open 新路径', () => {
    const env = fixture({ stage: true });
    expect(env.run().status).toBe(0);
    expect(env.version(env.finalTarget)).toBe('new');
    expect(fs.existsSync(env.target)).toBe(false); // 旧包随备份目录一起删掉
    expect(fs.existsSync(env.stagingDir)).toBe(false);
    expect(fs.readdirSync(env.apps)).toEqual(['CPM-o Desktop.app']);
    expect(fs.readFileSync(env.openLog, 'utf8').trim()).toBe(env.finalTarget);
    expect(fs.readFileSync(env.logFile, 'utf8')).toContain('应用文件名已归一');
  });

  it('异名且新路径已被占用：原有内容挪开后被新包替换', () => {
    const env = fixture({ stage: true });
    fs.mkdirSync(path.join(env.finalTarget, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(env.finalTarget, 'Contents', 'version.txt'), 'stale');
    expect(env.run().status).toBe(0);
    expect(env.version(env.finalTarget)).toBe('new');
    expect(fs.existsSync(env.target)).toBe(false);
    expect(fs.existsSync(env.stagingDir)).toBe(false);
    expect(fs.readdirSync(env.apps)).toEqual(['CPM-o Desktop.app']);
    expect(fs.readFileSync(env.logFile, 'utf8')).toContain('目标路径原有内容已挪开');
  });

  it('归一失败（新包缺失）：旧包回到旧路径、新路径原有内容原样放回，退出码非 0', () => {
    const env = fixture({ stage: false });
    fs.mkdirSync(path.join(env.finalTarget, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(env.finalTarget, 'Contents', 'version.txt'), 'stale');
    expect(env.run().status).toBe(1);
    expect(env.version(env.target)).toBe('old');
    expect(env.version(env.finalTarget)).toBe('stale');
    expect(fs.readFileSync(env.openLog, 'utf8').trim()).toBe(env.target); // 回滚后打开的是旧包
    const log = fs.readFileSync(env.logFile, 'utf8');
    expect(log).toContain('回滚');
    // 挪开过才谈得上放回：没有这一条就说明归一分支根本没走到，'stale' 完好只是因为没人动它
    expect(log).toContain('目标路径原有内容已挪开');
    expect(log).not.toContain('恢复失败');
  });
});

describe('prepareAutoInstall（假命令执行器）', () => {
  interface Call {
    command: string;
    args: readonly string[];
  }

  /** incoming = DMG 里那个 .app 的名字；与当前应用同名 = 原地换包，不同名 = 走文件名归一。 */
  function setup(options: { newTeam: string; oldTeam: string; incoming?: string }) {
    const incoming = options.incoming ?? 'CPM Harness.app';
    const root = tempDir();
    const apps = path.join(root, 'Applications');
    const target = path.join(apps, 'CPM Harness.app');
    fs.mkdirSync(path.join(target, 'Contents'), { recursive: true });
    const mount = path.join(root, 'Volumes', 'CPM Harness');
    fs.mkdirSync(path.join(mount, incoming, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(mount, incoming, 'Contents', 'version.txt'), 'new');
    fs.symlinkSync('/Applications', path.join(mount, 'Applications'));
    const calls: Call[] = [];
    const run: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (command === 'hdiutil' && args[0] === 'attach') return { code: 0, stdout: '<plist/>', stderr: '' };
      if (command === 'plutil') {
        return { code: 0, stdout: JSON.stringify({ 'system-entities': [{ 'mount-point': mount }] }), stderr: '' };
      }
      if (command === 'ditto') {
        fs.cpSync(args[0]!, args[1]!, { recursive: true });
        return { code: 0, stdout: '', stderr: '' };
      }
      if (command === 'codesign' && args[0] === '--verify') return { code: 0, stdout: '', stderr: '' };
      if (command === 'codesign' && args[0] === '-dv') {
        const team = args[2] === target ? options.oldTeam : options.newTeam;
        return { code: 0, stdout: '', stderr: `Identifier=cn.modelbest.cpm-harness\nTeamIdentifier=${team}\n` };
      }
      if (command === 'hdiutil' && args[0] === 'detach') return { code: 0, stdout: '', stderr: '' };
      return { code: 1, stdout: '', stderr: `unexpected ${command}` };
    };
    return { root, apps, target, mount, incoming, calls, run, logsDir: path.join(root, 'logs'), tmpDir: path.join(root, 'tmp') };
  }

  it('同团队签名：拷到目标同目录隐藏临时目录、验签、卸载、写换包脚本', async () => {
    const env = setup({ newTeam: 'TEAMID1234', oldTeam: 'TEAMID1234' });
    fs.mkdirSync(env.tmpDir);
    const { script, stagedApp, finalTarget } = await prepareAutoInstall({
      dmg: '/tmp/CPM Harness-0.1.1.dmg',
      version: '0.1.1',
      appPath: env.target,
      logsDir: env.logsDir,
      waitPids: [process.pid],
      tmpDir: env.tmpDir,
      run: env.run,
      now: () => 42,
    });
    expect(script).toBe(path.join(env.tmpDir, 'cpmo-desktop-update-42.sh'));
    expect(path.dirname(path.dirname(stagedApp))).toBe(env.apps);
    expect(path.basename(stagedApp)).toBe('CPM Harness.app');
    // DMG 里的 .app 与当前应用同名 → 原地换包，脚本里 FINAL == TARGET
    expect(finalTarget).toBe(env.target);
    expect(fs.readFileSync(path.join(stagedApp, 'Contents', 'version.txt'), 'utf8')).toBe('new');
    const text = fs.readFileSync(script, 'utf8');
    expect(text).toContain(shellQuote(env.target));
    expect(text).toContain(`WAIT_PIDS='${process.pid}'`);
    expect(spawnSync('/bin/bash', ['-n', script]).status).toBe(0);
    const commands = env.calls.map((call) => `${call.command} ${call.args[0]}`);
    expect(commands).toEqual([
      'hdiutil attach',
      'plutil -convert',
      `ditto ${path.join(env.mount, 'CPM Harness.app')}`,
      'codesign --verify',
      'codesign -dv',
      'codesign -dv',
      `hdiutil detach`,
    ]);
    // 验签对象是拷出来的那份（将要就位的 bits）
    expect(env.calls.find((call) => call.args[0] === '--verify')?.args.at(-1)).toBe(stagedApp);
  });

  it('新包 bundle 名变了（产品更名）→ 按新名暂存、FINAL 指向同目录的新名', async () => {
    const env = setup({ newTeam: 'TEAMID1234', oldTeam: 'TEAMID1234', incoming: 'CPM-o Desktop.app' });
    fs.mkdirSync(env.tmpDir);
    const { script, stagedApp, finalTarget } = await prepareAutoInstall({
      dmg: '/tmp/CPM-o Desktop-0.2.52.dmg',
      version: '0.2.52',
      appPath: env.target,
      logsDir: env.logsDir,
      tmpDir: env.tmpDir,
      run: env.run,
      now: () => 7,
    });
    // 期望名取自新包自身，不是写死的字符串
    expect(path.basename(stagedApp)).toBe('CPM-o Desktop.app');
    expect(finalTarget).toBe(path.join(env.apps, 'CPM-o Desktop.app'));
    expect(path.dirname(finalTarget)).toBe(path.dirname(env.target));
    const text = fs.readFileSync(script, 'utf8');
    expect(text).toContain(`TARGET=${shellQuote(env.target)}`);
    expect(text).toContain(`FINAL=${shellQuote(finalTarget)}`);
    expect(spawnSync('/bin/bash', ['-n', script]).status).toBe(0);
    // 验签对象仍是将要就位的那一份；身份比对照旧（文件名不承担安全职责）
    expect(env.calls.find((call) => call.args[0] === '--verify')?.args.at(-1)).toBe(stagedApp);
    expect(env.calls.filter((call) => call.command === 'codesign' && call.args[0] === '-dv')).toHaveLength(2);
  });

  it('签名团队不一致 → InstallStepError，临时目录清掉、安装盘卸载', async () => {
    const env = setup({ newTeam: 'EVILTEAM01', oldTeam: 'TEAMID1234' });
    await expect(
      prepareAutoInstall({ dmg: '/tmp/x.dmg', version: '0.1.1', appPath: env.target, logsDir: env.logsDir, run: env.run }),
    ).rejects.toThrow(InstallStepError);
    const leftovers = fs.readdirSync(env.apps).filter((name) => name.startsWith('.cpmo-desktop-update-'));
    expect(leftovers).toEqual([]);
    expect(env.calls.some((call) => call.command === 'hdiutil' && call.args[0] === 'detach')).toBe(true);
  });

  it('当前应用未签名（TeamIdentifier not set）→ 拒绝自动安装', async () => {
    const env = setup({ newTeam: 'not set', oldTeam: 'not set' });
    await expect(
      prepareAutoInstall({ dmg: '/tmp/x.dmg', version: '0.1.1', appPath: env.target, logsDir: env.logsDir, run: env.run }),
    ).rejects.toThrow(/TeamIdentifier/);
  });

  it('挂载失败 → 直接报错（不留临时目录）', async () => {
    const env = setup({ newTeam: 'A', oldTeam: 'A' });
    const failing: CommandRunner = async (command, args) =>
      command === 'hdiutil' && args[0] === 'attach' ? { code: 1, stdout: '', stderr: 'hdiutil: attach failed - 映像已损坏' } : env.run(command, args);
    await expect(
      prepareAutoInstall({ dmg: '/tmp/x.dmg', version: '0.1.1', appPath: env.target, logsDir: env.logsDir, run: failing }),
    ).rejects.toThrow(/挂载安装包失败.*映像已损坏/);
    expect(fs.readdirSync(env.apps)).toEqual(['CPM Harness.app']);
  });
});
