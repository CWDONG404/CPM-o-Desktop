import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { ToolDefinition } from '@cpmo/protocol';
import { prepareSpawn, preparedSpawnOptions } from '../../services/platform-exec';

export interface TokenCountInput { texts: string[]; tools?: ToolDefinition[] }
export interface TokenCount { tokens: number; method: 'sdk' | 'utf8-bytes' }
export interface TextTokenCounter { count(input: TokenCountInput): Promise<TokenCount> }

export function byteTokenCount(input: TokenCountInput): TokenCount {
  return { tokens: input.texts.reduce((n, text) => n + Buffer.byteLength(text), 0) +
    (input.tools?.length ? Buffer.byteLength(JSON.stringify(input.tools)) : 0), method: 'utf8-bytes' };
}

/** One bounded, asynchronous worker shared by successive model sessions. */
export class SdkTokenCounter implements TextTokenCounter {
  private child?: ChildProcessWithoutNullStreams;
  private failed = false;
  private nextId = 0;
  private pendingBytes = 0;
  private readonly pending = new Map<number, {
    input: TokenCountInput; bytes: number; resolve: (value: TokenCount) => void; timer: NodeJS.Timeout;
  }>();

  constructor(private readonly python: string, private readonly warn: () => void) {}

  count(input: TokenCountInput): Promise<TokenCount> {
    if (this.failed) return Promise.resolve(byteTokenCount(input));
    const id = ++this.nextId;
    const line = JSON.stringify({ id, ...input }) + '\n';
    const bytes = Buffer.byteLength(line);
    if (this.pendingBytes + bytes > 1024 * 1024) {
      this.fail();
      return Promise.resolve(byteTokenCount(input));
    }
    if (!this.child) this.start();
    // 解释器起不来（同步失败）：start 已转入降级
    if (this.failed || !this.child) return Promise.resolve(byteTokenCount(input));
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.fail(), 15000);
      this.pending.set(id, { input, bytes, resolve, timer });
      this.pendingBytes += bytes;
      this.child!.stdin.write(line, (error) => { if (error) this.fail(); });
    });
  }

  private start(): void {
    // Windows：PATHEXT 定位、.cmd 包装经 cmd.exe、不弹控制台窗口；spawn 同步抛（批处理参数不合法等）直接降级为字节估算
    try {
      const launch = prepareSpawn(this.python, ['-u', path.join(__dirname, 'token-counter.py')]);
      this.child = spawn(launch.command, launch.args, { stdio: 'pipe', ...preparedSpawnOptions(launch) });
    } catch {
      this.fail();
      return;
    }
    this.child.on('error', () => this.fail());
    this.child.on('exit', () => this.fail());
    this.child.stdin.on('error', () => this.fail());
    // Do not log payloads or dependency tracebacks from a subprocess.
    this.child.stderr.resume();
    const lines = createInterface({ input: this.child.stdout });
    lines.on('line', (line) => {
      try {
        const result = JSON.parse(line) as { id: number; tokens?: number };
        const entry = this.pending.get(result.id);
        if (!entry) return;
        if (!Number.isSafeInteger(result.tokens) || result.tokens! < 0) { this.fail(); return; }
        this.pending.delete(result.id);
        this.pendingBytes -= entry.bytes;
        clearTimeout(entry.timer);
        entry.resolve({ tokens: result.tokens!, method: 'sdk' });
      } catch { this.fail(); }
    });
  }

  private fail(notify = true): void {
    if (this.failed) return;
    this.failed = true;
    if (notify) this.warn();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(byteTokenCount(entry.input));
    }
    this.pending.clear();
    this.pendingBytes = 0;
    this.child?.kill();
  }

  stop(): void { this.fail(false); }
}
