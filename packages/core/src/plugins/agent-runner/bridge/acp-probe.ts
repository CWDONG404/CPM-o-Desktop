/**
 * ACP 握手探测：只发 initialize（不建会话、不发 prompt、不耗模型额度），用于「检测是否已安装 / 是否讲 ACP」。
 * 拿到能力后关 stdin 正常收尾，宽限后 SIGTERM / SIGKILL。
 */
import type { AgentBridgeHandlers, AgentRunIdentity } from '../types';
import { AcpClient } from './acp-client';
import { shutdownProcess, type AgentSpawn } from './acp-spawn';
import type { AcpAgentCapabilities, AcpAuthMethod, AcpImplementation } from './acp-types';
import { withinMs } from './signals';

export interface AcpProbeResult {
  ok: boolean;
  protocolVersion?: number;
  agentInfo?: AcpImplementation;
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
  error?: string;
  exitCode?: number | null;
  durationMs: number;
}

const PROBE_RUN: AgentRunIdentity = { runId: 'acp-probe', taskId: 'acp-probe', profile: 'probe', policy: 'ask-all' };

/** 探测期间 agent 不该发审批 / 提问；万一发了一律拒绝。 */
const REFUSE_ALL: AgentBridgeHandlers = {
  ask: async () => ({ values: [], freeText: '', deferred: true }),
  authorize: async () => 'deny',
  progress: () => undefined,
};

export async function probeAcpAgent(
  spawn: AgentSpawn,
  launch: { cmd: string; args: string[]; env?: Record<string, string> },
  opts: { cwd: string; env: Record<string, string>; timeoutMs?: number; exitGraceMs?: number },
): Promise<AcpProbeResult> {
  const started = Date.now();
  const graceMs = opts.exitGraceMs ?? 3000;
  let proc;
  try {
    proc = spawn(launch.cmd, launch.args, { cwd: opts.cwd, env: { ...opts.env, ...(launch.env ?? {}) } });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), durationMs: Date.now() - started };
  }
  let stderr = '';
  proc.stderr.on('data', (c: Buffer | string) => {
    stderr = (stderr + c.toString()).slice(-2000);
  });
  let exitCode: number | null | undefined;
  let spawnError: unknown;
  const exited = proc.exited.then(
    (c) => {
      exitCode = c;
    },
    (err: unknown) => {
      spawnError = err;
    },
  );
  const client = new AcpClient(proc.stdout, proc.stdin, {
    run: PROBE_RUN,
    handlers: REFUSE_ALL,
    requestTimeoutMs: opts.timeoutMs ?? 30_000,
  });
  void exited.then(() => client.close());
  let result: Omit<AcpProbeResult, 'durationMs' | 'exitCode'>;
  try {
    const init = await client.initialize();
    result = {
      ok: true,
      protocolVersion: init.protocolVersion,
      ...(init.agentInfo ? { agentInfo: init.agentInfo } : {}),
      agentCapabilities: init.agentCapabilities ?? {},
      authMethods: init.authMethods ?? [],
    };
  } catch (err) {
    await withinMs(exited, 300);
    const code = (spawnError as NodeJS.ErrnoException | undefined)?.code;
    const msg = code === 'ENOENT' ? `未找到可执行文件：${launch.cmd}` : err instanceof Error ? err.message : String(err);
    result = { ok: false, error: stderr.trim() !== '' ? `${msg}\n[stderr] ${stderr.trim().slice(-600)}` : msg };
  }
  await shutdownProcess(proc, exited, true, graceMs);
  client.close();
  return { ...result, ...(exitCode !== undefined ? { exitCode } : {}), durationMs: Date.now() - started };
}
