/**
 * 子智能体完整运行日志：<workdir>/.cpm-agent/<runId>.jsonl（0600，JSONL）。
 *
 * - CLI stdout 的 JSON 行原样写入（各家原生事件，便于对照排查）；其余条目带 `_cpm` 字段：
 *   meta（启动参数 / 模式 / 策略）、stdout（非 JSON 行）、stderr、stdin（我方写入的控制消息）、note、end（汇总）；
 * - 写入前抹掉登记的密钥（与总线 / executor_runs / 进度消息同一份 RunSecrets：MCP 一次性 token、档位 env 值、
 *   从宿主继承的 provider key；JSON 转义后的形式也换）；单文件上限 64MB，超出只记一条截断标记。
 */
import fs from 'node:fs';
import path from 'node:path';
import { RunSecrets } from './run-secrets';

const RUN_LOG_MAX_BYTES = 64 * 1024 * 1024;

export class AgentRunLog {
  readonly path: string;
  private stream: fs.WriteStream | undefined;
  private bytes = 0;
  private truncated = false;

  constructor(dir: string, runId: string, private readonly secrets: RunSecrets = new RunSecrets()) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = path.join(dir, `${runId}.jsonl`);
    try {
      const stream = fs.createWriteStream(this.path, { flags: 'a', mode: 0o600 });
      stream.on('error', () => {
        this.stream = undefined; // 磁盘满等：日志失败不反噬运行
      });
      this.stream = stream;
    } catch {
      this.stream = undefined;
    }
  }

  /** 登记需要抹掉的密钥（过短的值不登记，免得误伤正文）。 */
  addSecret(value: string | undefined): void {
    this.secrets.add(value);
  }

  /** CLI 的一行原始 stdout（JSON 行原样写；其余包成 _cpm=stdout）。 */
  stdout(line: string): void {
    const trimmed = line.trim();
    if (trimmed === '') return;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) this.write(trimmed);
    else this.entry('stdout', { line });
  }

  entry(kind: string, data: Record<string, unknown> = {}): void {
    let line: string;
    try {
      line = JSON.stringify({ _cpm: kind, at: Date.now(), ...data });
    } catch {
      line = JSON.stringify({ _cpm: kind, at: Date.now(), unserializable: true });
    }
    this.write(line);
  }

  close(): Promise<void> {
    const stream = this.stream;
    this.stream = undefined;
    if (stream === undefined) return Promise.resolve();
    return new Promise((resolve) => stream.end(() => resolve()));
  }

  private write(line: string): void {
    if (this.stream === undefined || this.truncated) return;
    const scrubbed = this.secrets.redact(line);
    const size = Buffer.byteLength(scrubbed, 'utf8') + 1;
    if (this.bytes + size > RUN_LOG_MAX_BYTES) {
      this.truncated = true;
      this.stream.write(`${JSON.stringify({ _cpm: 'truncated', at: Date.now(), maxBytes: RUN_LOG_MAX_BYTES })}\n`);
      return;
    }
    this.bytes += size;
    this.stream.write(`${scrubbed}\n`);
  }
}
