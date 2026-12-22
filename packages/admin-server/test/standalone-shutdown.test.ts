/**
 * 独立入口（node dist/index.js / tsx src/index.ts）的优雅退出：
 * - installShutdownSignals：第一次 SIGINT / SIGTERM → close() 跑完再以 0 退出；close 出错以 1 退出；
 *   超过上限强制退出；退出途中再来一次信号立即退出；可解除接管；
 * - 真起一个独立进程发 SIGTERM：自己以 0 退出（不是被信号杀掉），库干净关闭（WAL / shm 文件随最后一个连接删掉）
 *   ——开发服务（tsx watch 重启）与进程管理器（kill → 10 秒后 kill -9）停服时不再丢最后一段转写。
 */
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { installShutdownSignals, STANDALONE_SHUTDOWN_GRACE_MS } from '../src/index';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function harness(close: () => Promise<void>, graceMs = 1_000) {
  const target = new EventEmitter();
  const exits: number[] = [];
  const lines: string[] = [];
  const uninstall = installShutdownSignals(close, { target, graceMs, exit: (code) => exits.push(code), log: (line) => lines.push(line) });
  return { target, exits, lines, uninstall };
}

describe('installShutdownSignals', () => {
  it('SIGTERM / SIGINT：close 跑完才以 0 退出；退出途中再来一次信号立即退出', async () => {
    let release: () => void = () => undefined;
    let closes = 0;
    const { target, exits, lines } = harness(() => {
      closes += 1;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    target.emit('SIGTERM', 'SIGTERM');
    await flush();
    expect(closes).toBe(1);
    expect(exits).toEqual([]); // 收尾没跑完不退出
    expect(lines[0]).toContain('收到 SIGTERM');
    target.emit('SIGINT', 'SIGINT'); // 再按一次 Ctrl-C
    expect(exits).toEqual([1]);
    release();
    await flush();
    expect(closes).toBe(1);
  });

  it('正常收尾以 0 退出；收尾出错以 1 退出', async () => {
    const ok = harness(async () => undefined);
    ok.target.emit('SIGINT', 'SIGINT');
    await flush();
    expect(ok.exits).toEqual([0]);
    const failing = harness(async () => {
      throw new Error('boom');
    });
    failing.target.emit('SIGTERM', 'SIGTERM');
    await flush();
    expect(failing.exits).toEqual([1]);
    expect(failing.lines.at(-1)).toContain('boom');
  });

  it('收尾卡住超过上限强制退出；解除接管后信号不再处理', async () => {
    const stuck = harness(() => new Promise<void>(() => undefined), 20);
    stuck.target.emit('SIGTERM', 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(stuck.exits).toEqual([1]);
    const off = harness(async () => undefined);
    off.uninstall();
    off.target.emit('SIGTERM', 'SIGTERM');
    await flush();
    expect(off.exits).toEqual([]);
    expect(STANDALONE_SHUTDOWN_GRACE_MS).toBeLessThan(10_000); // 进程管理器一般 10 秒后 kill -9
  });
});

describe('独立进程收到 SIGTERM', () => {
  it('自己以 0 退出、库干净关闭（WAL / shm 已删）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-standalone-'));
    tmpDirs.push(root);
    const dataDir = path.join(root, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const dbFile = path.join(dataDir, 'harness.db');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ADMIN_PORT: '0',
      CPM_BIND_HOST: '127.0.0.1',
      CPM_DATA_DIR: dataDir,
      CPM_DB_FILE: dbFile,
      CPM_HARNESS_HOME: root, // 故意用旧名：真子进程里走一遍兼容层的回落路径
      CPM_CONFIG_FILE: path.join(root, 'no-such-config.json'),
      CPM_DYNAMIC_TOOLS_DIR: path.join(root, 'dynamic'),
    };
    delete env.BRAIN_API_KEY;
    delete env.O5_BACKEND_TOKEN;
    const child = spawn(process.execPath, ['--require', 'tsx/cjs', 'src/index.ts'], {
      cwd: path.resolve(__dirname, '..'),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.on('exit', (code, signal) => resolve({ code, signal }));
    });
    try {
      for (let waited = 0; !output.includes('listening on') && waited < 30_000; waited += 100) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(output).toContain('listening on');
      expect(fs.existsSync(`${dbFile}-wal`)).toBe(true); // 运行中：WAL 在
      child.kill('SIGTERM');
      const result = await Promise.race([
        exited,
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), STANDALONE_SHUTDOWN_GRACE_MS + 3_000)),
      ]);
      expect(result).toEqual({ code: 0, signal: null });
      expect(output).toContain('收到 SIGTERM');
      expect(fs.existsSync(`${dbFile}-wal`)).toBe(false);
      expect(fs.existsSync(`${dbFile}-shm`)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, 45_000);
});
