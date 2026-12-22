/**
 * runner 的小工具：事件累加（会话 id / 最终产出 / 用量）、失败说明人话化、ACP 模式的模型注入、0600 文件落盘
 * （claude / codex 适配器的下载 / 启动失败说明在 adapters.ts）。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { ExecResult } from '@cpmo/protocol';
import type { AcpAgentProfile } from './bridge';
import type { AgentLaunchFile } from './drivers/types';
import type { ResolvedAgentProfile } from './profiles';
import type { AgentEvent } from './types';

/** 事件累加：会话 id、最终产出（final 优先，缺省取最后一段非空文本）、用量（增量求和）、最近一条错误。 */
export class EventAccumulator {
  sessionId: string | undefined;
  finalText: string | undefined;
  finalIsError = false;
  lastText: string | undefined;
  lastError: string | undefined;
  private readonly sums: { inputTokens?: number; outputTokens?: number; costUsd?: number } = {};

  observe(event: AgentEvent): void {
    switch (event.kind) {
      case 'session':
        this.sessionId = event.sessionId;
        return;
      case 'text':
        if (event.text.trim() !== '') this.lastText = event.text;
        return;
      case 'final':
        this.finalText = event.text;
        this.finalIsError = event.isError === true;
        return;
      case 'error':
        this.lastError = event.message;
        return;
      case 'usage':
        for (const key of ['inputTokens', 'outputTokens', 'costUsd'] as const) {
          const value = event[key];
          if (value !== undefined) this.sums[key] = (this.sums[key] ?? 0) + value;
        }
        return;
      default:
        return;
    }
  }

  /** 最终产出全文。 */
  get text(): string {
    return this.finalText !== undefined && this.finalText.trim() !== '' ? this.finalText : (this.lastText ?? this.finalText ?? '');
  }

  get usage(): { inputTokens?: number; outputTokens?: number; costUsd?: number } | undefined {
    return Object.keys(this.sums).length > 0 ? { ...this.sums } : undefined;
  }
}

export interface ExecFailureInput {
  result: ExecResult;
  killed: 'timeout' | 'cancelled' | undefined;
  profile: ResolvedAgentProfile;
  driverLabel: string;
  installHint: string;
  acc: EventAccumulator;
  stderrTail: string;
}

/** 原生模式的失败说明（undefined = 成功）。 */
export function describeExecFailure(input: ExecFailureInput): string | undefined {
  const { result, killed, profile, acc } = input;
  if (killed === 'timeout') {
    return `子智能体超时（${Math.round(profile.timeoutMs / 1000)} 秒，等你回答的时间不计）——可在「能力」页 › 子智能体 › 设置（档位覆盖） 调大该档位 timeoutMs，或把任务拆小。`;
  }
  if (killed === 'cancelled') return '子智能体已取消。';
  if (result.error !== undefined && /ENOENT/.test(result.error)) {
    return `未找到 ${input.driverLabel} 可执行文件：${profile.binPath}（${input.installHint}；或在「能力」页 › 子智能体 › 设置（档位覆盖） 修改该档位 binPath）。`;
  }
  if (result.error !== undefined && /E2BIG/.test(result.error)) {
    return `${input.driverLabel} 的启动参数 / 环境变量总长超过系统上限（E2BIG），进程没能启动。请缩短任务描述（长内容先写进工作区文件再引用），或精简档位 extraArgs / env。`;
  }
  if (result.error !== undefined) return result.error;
  const detail = acc.lastError ?? input.stderrTail.trim().split('\n').slice(-3).join(' ').slice(-300);
  if (result.exitCode !== 0) {
    return `${input.driverLabel} 异常退出（退出码 ${result.exitCode ?? 'null'}）${detail !== '' ? `：${detail}` : ''}`;
  }
  if (acc.finalIsError) return `${input.driverLabel} 报告失败：${(acc.finalText ?? detail).slice(0, 300)}`;
  return undefined;
}

export interface AcpModelOptions {
  /** 叠在启动计划 env 之上的环境变量。 */
  env: Record<string, string>;
  /** codex-acp / opencode 的配置注入基底（与 MCP 片段深合并）。 */
  baseConfig?: Record<string, unknown>;
  files: AgentLaunchFile[];
  notes: string[];
  rewriteArgs(args: string[]): string[];
}

/**
 * ACP 模式下把档位 model / 自定义模型 env 交给各家（ACP 没有通用的 set_model）：
 * claude-agent-acp 读 ANTHROPIC_MODEL；codex-acp 经 CODEX_CONFIG.model、opencode 经 OPENCODE_CONFIG_CONTENT.model（都作为
 * baseConfig 交给启动计划，与 MCP 片段 / permission 合并后由计划写环境变量——这里不能另写同名变量把它覆盖掉）；
 * grok 是 `agent -m <model>`；openhands 是 LLM_MODEL + --override-with-envs；dsh 的 agent-default-model 补丁由启动计划
 * 排在用户补丁之后、安全补丁之前。
 */
export function acpModelOptions(
  driver: AcpAgentProfile,
  profile: Pick<ResolvedAgentProfile, 'model' | 'env'>,
): AcpModelOptions {
  const model = profile.model;
  const options: AcpModelOptions = { env: {}, files: [], notes: [], rewriteArgs: (args) => args };
  switch (driver) {
    case 'claude':
      if (model !== undefined) options.env.ANTHROPIC_MODEL = model;
      break;
    case 'codex':
    case 'opencode':
      if (model !== undefined) options.baseConfig = { model };
      break;
    case 'grok':
      if (model !== undefined) options.rewriteArgs = (args) => insertAfter(args, 'agent', [`--model=${model}`]);
      break;
    case 'openhands': {
      options.env.OPENHANDS_SUPPRESS_BANNER = '1';
      if (model !== undefined) options.env.LLM_MODEL = model;
      if (model !== undefined || Object.keys(profile.env).some((key) => key.startsWith('LLM_'))) {
        options.rewriteArgs = (args) => insertAfter(args, 'acp', ['--override-with-envs']);
      }
      break;
    }
    case 'dsh':
      break;
  }
  return options;
}

function insertAfter(args: string[], anchor: string, inserted: string[]): string[] {
  const index = args.indexOf(anchor);
  return index < 0 ? [...inserted, ...args] : [...args.slice(0, index + 1), ...inserted, ...args.slice(index + 1)];
}

/** 启动前写入 0600 文件（父目录 0700）。 */
export function writeFiles(files: readonly AgentLaunchFile[]): void {
  for (const file of files) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file.path, file.content, { mode: file.mode });
  }
}
