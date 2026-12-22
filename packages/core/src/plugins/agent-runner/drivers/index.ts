/**
 * 驱动注册表：每个 CLI 一个驱动（drivers/<cli>.ts），generic 兜底自定义可执行文件。
 */
import { claudeDriver } from './claude';
import { codexDriver } from './codex';
import { dshDriver } from './dsh';
import { genericDriver } from './generic';
import { grokDriver } from './grok';
import { opencodeDriver } from './opencode';
import { openhandsDriver } from './openhands';
import type { AgentDriver, AgentDriverId } from './types';

export const AGENT_DRIVERS: Readonly<Record<AgentDriverId, AgentDriver>> = {
  claude: claudeDriver,
  codex: codexDriver,
  grok: grokDriver,
  opencode: opencodeDriver,
  openhands: openhandsDriver,
  dsh: dshDriver,
  generic: genericDriver,
};

/** 六个内置 CLI（展示顺序）。 */
export const BUILTIN_CLI_DRIVERS: readonly Exclude<AgentDriverId, 'generic'>[] = ['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh'];

export function getAgentDriver(id: AgentDriverId): AgentDriver {
  return AGENT_DRIVERS[id];
}

export type { AgentDriver, AgentDriverId, AgentDriverInfo, AgentMode, AgentModeCapability, NativeAgentMode } from './types';
export { AGENT_DRIVER_IDS, AGENT_MODES } from './types';
