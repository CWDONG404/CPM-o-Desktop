/**
 * 真实 CLI 的 ACP 握手核对（默认跳过；CPM_ACP_REAL=1 时运行）：只发 initialize，不建会话、不发 prompt、不耗额度。
 * 每家都用临时 HOME / XDG / GROK_HOME 隔离，不读写用户自己的配置目录。
 *   CPM_ACP_REAL=1 pnpm -F @cpmo/core exec vitest run test/agent-bridge-acp-real.test.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACP_AGENT_COMMANDS, type AcpAgentProfile } from '../src/plugins/agent-runner/bridge/acp-commands';
import { probeAcpAgent } from '../src/plugins/agent-runner/bridge/acp-probe';
import { childProcessSpawn } from '../src/plugins/agent-runner/bridge/acp-spawn';

const enabled = process.env.CPM_ACP_REAL === '1';
const profiles = (process.env.CPM_ACP_REAL_PROFILES ?? 'grok,opencode').split(',') as AcpAgentProfile[];

function isolatedEnv(root: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: path.join(root, 'home'),
    GROK_HOME: path.join(root, 'grok-home'),
    XDG_CONFIG_HOME: path.join(root, 'xdg-config'),
    XDG_DATA_HOME: path.join(root, 'xdg-data'),
    XDG_STATE_HOME: path.join(root, 'xdg-state'),
    XDG_CACHE_HOME: path.join(root, 'xdg-cache'),
    DSH_TELEMETRY_DISABLED: '1',
    // dsh 的 profile 目录（如调研时装好的 /tmp 副本）；不给则用临时 HOME 下的默认位置
    ...(process.env.DSH_HOME !== undefined ? { DSH_HOME: process.env.DSH_HOME } : {}),
  };
}

describe.skipIf(!enabled)('真实 CLI 的 ACP initialize 握手', () => {
  for (const profile of profiles) {
    it(`${profile}：${ACP_AGENT_COMMANDS[profile].cmd} ${ACP_AGENT_COMMANDS[profile].args.join(' ')}`, async () => {
      const root = mkdtempSync(path.join(tmpdir(), `acp-real-${profile}-`));
      try {
        const spec = ACP_AGENT_COMMANDS[profile];
        const cmd = process.env[`CPM_ACP_BIN_${profile.toUpperCase()}`] ?? spec.cmd;
        const result = await probeAcpAgent(childProcessSpawn, { cmd, args: spec.args }, { cwd: root, env: isolatedEnv(root), timeoutMs: 60_000 });
        console.log(`[acp-real] ${profile}: ${JSON.stringify(result, null, 2)}`);
        expect(result.ok, result.error).toBe(true);
        expect(result.protocolVersion).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);
  }
});
