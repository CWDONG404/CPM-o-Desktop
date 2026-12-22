/**
 * 一次子智能体运行的环境变量白名单与密钥登记（安全审查 P2-6 / P2-7）：
 * - agentEnvAllowlist：通用变量 + **只属于该驱动**的 provider 变量（claude 拿不到 OPENAI_API_KEY 等）；
 * - RunSecrets：同一份密钥清单（档位 env 的值、MCP 一次性 token、从宿主白名单继承的 provider key 值、带账号密码的代理地址），
 *   运行日志、executor 的总线分片与 executor_runs、进度消息都按它抹成 ***。
 */
import {
  AGENT_RUNNER_ENV_COMMON,
  AGENT_RUNNER_PROVIDER_ENV,
  AGENT_RUNNER_PROVIDER_KEYS,
  AGENT_RUNNER_SECRET_ENV_PATTERN,
  EXEC_SECRET_MIN_CHARS,
} from '../../constants';
import { normalizeSecrets, redactSecrets } from '../../services/executor';
import type { AgentDriverId } from './drivers/types';

/** 该驱动子进程可从宿主继承的变量（执行器另有 PATH / HOME / LANG / TMPDIR 基础集）。 */
export function agentEnvAllowlist(driver: AgentDriverId, model?: string): string[] {
  let provider = AGENT_RUNNER_PROVIDER_ENV[driver];
  if (driver === 'opencode' && model !== undefined && model.includes('/')) {
    const known = AGENT_RUNNER_PROVIDER_KEYS[model.slice(0, model.indexOf('/')).toLowerCase()];
    if (known !== undefined) provider = known;
  }
  return [...AGENT_RUNNER_ENV_COMMON, ...provider];
}

/** 代理地址里带账号密码（scheme://user:pass@host）。 */
const CREDENTIAL_URL = /:\/\/[^/\s@]*:[^/\s@]*@/;

export class RunSecrets {
  private readonly raw = new Set<string>();
  private cache: string[] | undefined;

  /** 登记一个密钥值（过短的不登记，免得误伤正文）。 */
  add(value: string | undefined): void {
    if (value === undefined || value.length < EXEC_SECRET_MIN_CHARS || this.raw.has(value)) return;
    this.raw.add(value);
    this.cache = undefined;
  }

  /** 从宿主继承进子进程的变量里：名字像密钥的（*_API_KEY / *_TOKEN / *_SECRET …）与带账号密码的代理地址都登记。 */
  addInherited(keys: readonly string[], env: NodeJS.ProcessEnv = process.env): void {
    for (const key of keys) {
      const value = env[key];
      if (value === undefined || value === '') continue;
      if (AGENT_RUNNER_SECRET_ENV_PATTERN.test(key) || CREDENTIAL_URL.test(value)) this.add(value);
    }
  }

  /** 规整后的清单（含 JSON 转义形式，长的在前），给 executor 的 redact 选项。 */
  list(): string[] {
    this.cache ??= normalizeSecrets(this.raw);
    return this.cache;
  }

  redact(text: string): string {
    const list = this.list();
    return list.length > 0 ? redactSecrets(text, list) : text;
  }
}
