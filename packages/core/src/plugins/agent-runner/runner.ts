/**
 * 一次子智能体运行的执行体：
 * - 原生模式（headless / interactive）：executor.launch（进程组、超时、审计）+ 驱动会话（参数 / 解析 / 控制协议）；
 * - ACP 模式：见 runner-acp.ts（桥接层 runAcpAgent + 进程组 spawn）。
 * 两条路都产出 AgentRunOutcome；事件经 spec.onEvent 交给 center（进度消息 / 总线），完整原始输出落运行日志。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ExecHandle } from '../../services/executor';
import { endpointFromRegistration } from './bridge';
import { resolveAgentBinary } from './binaries';
import { AGENT_DRIVERS, type AgentDriver, type NativeAgentMode } from './drivers';
import { AgentLaunchError } from './drivers/common';
import type { AgentSession, AgentSessionIO } from './drivers/types';
import { guardLeadingSlash } from './argv-safety';
import { hazardRefusal, projectConfigHazards } from './project-hazards';
import { AgentRunLog } from './run-log';
import { agentEnvAllowlist, RunSecrets } from './run-secrets';
import { childEnv, withSignal, type AgentRunOutcome, type AgentRunSpec, type RunScope } from './run-scope';
import { describeExecFailure, EventAccumulator, writeFiles } from './run-support';
import { runAcpMode } from './runner-acp';

export type { AgentRunOutcome, AgentRunSpec } from './run-scope';

/** <workdir>/.cpm-agent 必须是真目录：之前的子智能体若把它换成链接，日志与含 MCP token 的 0600 配置会被引到别处。 */
function assertRealRunDir(runDir: string): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(runDir);
  } catch {
    return; // 不存在：AgentRunLog 新建
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`工作目录里的 .cpm-agent 不是普通目录（可能被换成了符号链接），已拒绝运行：${runDir}`);
  }
}

export async function executeAgentRun(spec: AgentRunSpec): Promise<AgentRunOutcome> {
  const runDir = spec.runDir ?? path.join(spec.cwd, '.cpm-agent');
  assertRealRunDir(runDir);
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  // 同一份密钥清单：档位 env 的值 + 从宿主继承的 provider key（MCP token 注册后再加）——日志、总线、executor_runs、进度消息共用
  const secrets = spec.secrets ?? new RunSecrets();
  const envAllowlist = agentEnvAllowlist(spec.profile.driver, spec.profile.model);
  for (const value of Object.values(spec.profile.env)) secrets.add(value);
  secrets.addInherited(envAllowlist);
  const log = new AgentRunLog(runDir, spec.identity.runId, secrets);
  const configDir = path.join(runDir, spec.identity.runId);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const acc = new EventAccumulator();
  const scope: RunScope = {
    spec,
    log,
    acc,
    notes: [],
    emit: (event) => {
      acc.observe(event);
      try {
        spec.onEvent(event);
      } catch {
        // 观察通道异常不反噬运行
      }
    },
    configDir,
    abort: new AbortController(),
    startedAt: Date.now(),
    secrets,
    envAllowlist,
    task: guardLeadingSlash(spec.task),
  };
  let revoke: (() => Promise<void>) | undefined;
  try {
    const capability = AGENT_DRIVERS[spec.profile.driver].modes[spec.mode];
    if (spec.bridge !== undefined && capability?.mcp === true) {
      try {
        const registration = await spec.bridge.register(spec.identity, { signal: scope.abort.signal });
        secrets.add(registration.token);
        scope.endpoint = endpointFromRegistration(registration);
        scope.bridgeServerName = registration.serverName;
        revoke = () => registration.revoke();
      } catch (error) {
        scope.notes.push(`CPM-o Desktop MCP 桥启动失败，本次运行没有 ask_user / report_progress：${String(error).slice(0, 160)}`);
      }
    }
    log.entry('meta', {
      runId: spec.identity.runId,
      taskId: spec.identity.taskId,
      profile: spec.profile.name,
      driver: spec.profile.driver,
      mode: spec.mode,
      policy: spec.policy,
      cwd: spec.cwd,
      mcp: scope.endpoint !== undefined,
      ...(spec.resumeSessionId !== undefined ? { resumeSessionId: spec.resumeSessionId } : {}),
    });
    // 启动前检查：工作区里有该 CLI 会自动执行、CPM-o Desktop 又关不掉的项目配置时，非放手档拒绝运行（P0-5）
    const hazards = spec.trustedWorkspace === true ? { found: [] } : projectConfigHazards(spec.profile.driver, spec.mode, spec.cwd, spec.workspaceRoot ?? spec.cwd);
    const outcome =
      hazards.found.length > 0 && spec.policy !== 'auto-all'
        ? { ok: false, text: '', exitCode: null, durationMs: Date.now() - scope.startedAt, logPath: log.path, notes: scope.notes, error: hazardRefusal(AGENT_DRIVERS[spec.profile.driver].label, hazards) }
        : spec.mode === 'acp'
          ? await runAcpMode(scope)
          : await runNativeMode(scope, spec.mode);
    log.entry('end', { ok: outcome.ok, exitCode: outcome.exitCode, durationMs: outcome.durationMs, error: outcome.error, sessionId: outcome.sessionId, usage: outcome.usage });
    return outcome;
  } finally {
    scope.abort.abort();
    await revoke?.().catch(() => undefined);
    fs.rmSync(configDir, { recursive: true, force: true });
    await log.close();
  }
}

// ─── 原生模式（headless / interactive） ────────────────────────────

async function runNativeMode(scope: RunScope, mode: NativeAgentMode): Promise<AgentRunOutcome> {
  const { spec, log } = scope;
  const driver = AGENT_DRIVERS[spec.profile.driver];
  let session: AgentSession;
  try {
    session = createNativeSession(scope, mode);
  } catch (error) {
    if (!(error instanceof AgentLaunchError)) throw error;
    // 驱动拒绝启动（参数无法安全构造）：不起进程，清晰失败
    return { ok: false, text: '', exitCode: null, durationMs: Date.now() - scope.startedAt, logPath: log.path, notes: scope.notes, error: error.message };
  }
  return runNativeSession(scope, session, driver);
}

function createNativeSession(scope: RunScope, mode: NativeAgentMode): AgentSession {
  const { spec } = scope;
  return AGENT_DRIVERS[spec.profile.driver].createSession({
    mode,
    task: scope.task,
    cwd: spec.cwd,
    policy: spec.policy,
    extraArgs: spec.profile.extraArgs,
    env: spec.profile.env,
    configDir: scope.configDir,
    ...(spec.profile.model !== undefined ? { model: spec.profile.model } : {}),
    ...(spec.resumeSessionId !== undefined ? { resumeSessionId: spec.resumeSessionId } : {}),
    ...(scope.endpoint !== undefined ? { mcp: scope.endpoint } : {}),
  });
}

async function runNativeSession(scope: RunScope, session: AgentSession, driver: AgentDriver): Promise<AgentRunOutcome> {
  const { spec, log, emit } = scope;
  scope.notes.push(...session.launch.notes);
  writeFiles(session.launch.files);
  const bin = resolveAgentBinary(spec.profile.binPath) ?? spec.profile.binPath;
  const stderrTail: string[] = [];
  let handle: ExecHandle | undefined;
  let stopReason: 'timeout' | 'cancelled' | undefined;
  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      log.entry('note', { driverError: String(error).slice(0, 300) });
    }
  };
  const io: AgentSessionIO = {
    writeLine: (line) => {
      log.entry('stdin', { line: line.length > 8_000 ? `${line.slice(0, 8_000)}…` : line });
      return handle?.write(`${line}\n`) ?? false;
    },
    endInput: () => handle?.endInput(),
    emit,
    ask: (question, signal) => withSignal(signal, scope.abort.signal, (merged) => spec.handlers.ask(spec.identity, question, merged)),
    authorize: (request, signal) => withSignal(signal, scope.abort.signal, (merged) => spec.handlers.authorize(spec.identity, request, merged)),
    note: (entry) => log.entry('note', entry),
    signal: scope.abort.signal,
  };
  handle = spec.executor.launch(
    {
      taskId: spec.identity.taskId,
      driver: 'local',
      cmd: bin,
      args: session.launch.args,
      payloadArgs: session.launch.payloadArgs,
      cwd: spec.cwd,
      env: childEnv(bin, spec.profile.env, session.launch.env),
      envAllowlist: scope.envAllowlist,
      timeoutMs: spec.profile.timeoutMs,
    },
    {
      // 审计落进 agent-runner 受理时登记的那一行（同一 id），历史查询一行看全
      runId: spec.identity.runId,
      stdin: session.launch.stdin,
      reapGroupOnExit: true,
      redact: scope.secrets.list(),
      onLine: (stream, line, meta) => {
        if (stream === 'stdout') {
          log.stdout(line);
          safe(() => session.onStdout(line, io, meta));
        } else {
          log.entry('stderr', { line });
          stderrTail.push(line.length > 2_000 ? `…${line.slice(-2_000)}` : line);
          if (stderrTail.length > 40) stderrTail.shift();
          safe(() => session.onStderr?.(line, io));
        }
      },
      onStopRequested: (reason) => {
        stopReason = reason;
        scope.abort.abort();
        safe(() => session.interrupt?.(io));
      },
    },
  );
  const live = handle;
  spec.registerPause(() => live.pauseTimeout());
  const onExternalAbort = (): void => live.cancel();
  if (spec.signal?.aborted === true) live.cancel();
  else spec.signal?.addEventListener('abort', onExternalAbort, { once: true });
  safe(() => session.start?.(io));
  if (session.launch.stdinText !== undefined) {
    live.write(session.launch.stdinText);
    live.endInput();
  }
  const result = await live.done;
  spec.signal?.removeEventListener('abort', onExternalAbort);
  safe(() => session.finish?.(io));
  for (const file of session.launch.files) fs.rmSync(file.path, { force: true });

  const killed = result.killed ?? stopReason;
  const error = describeExecFailure({
    result,
    killed,
    profile: spec.profile,
    driverLabel: driver.label,
    installHint: driver.installHint,
    acc: scope.acc,
    stderrTail: stderrTail.join('\n'),
  });
  return {
    ok: error === undefined,
    text: scope.acc.text,
    exitCode: result.exitCode,
    durationMs: Date.now() - scope.startedAt,
    logPath: log.path,
    notes: scope.notes,
    execRunId: result.runId,
    ...(scope.acc.sessionId !== undefined ? { sessionId: scope.acc.sessionId } : {}),
    ...(killed !== undefined ? { killed } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(scope.acc.usage !== undefined ? { usage: scope.acc.usage } : {}),
  };
}
