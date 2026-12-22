/**
 * agent-runner 桥接层：各 CLI 的 MCP 注入配置生成（纯函数）。
 * 核心断言：token 不进命令行参数；工具超时统一 600s（> 提问超时 120s）；只追加我们自己的 server。
 */
import { describe, expect, it } from 'vitest';
import {
  DSH_PRIVACY_PATCH_YAML,
  MCP_BRIDGE_TOKEN_ENV,
  MCP_BRIDGE_TOKEN_ENV_LEGACY,
  acpMcpServers,
  claudeMcpConfigJson,
  claudeMcpInjection,
  codexAcpMcpInjection,
  codexMcpInjection,
  dshMcpPatchYaml,
  dshPatchInjection,
  endpointFromRegistration,
  grokMcpToml,
  mcpBridgeTokenEnv,
  mergeConfig,
  opencodeMcpInjection,
  type McpBridgeEndpoint,
} from '../src/plugins/agent-runner/bridge/mcp-config';

const TOKEN = 'cpmmcp_secret-token-value';
const EP: McpBridgeEndpoint = { name: 'cpm_harness', url: 'http://127.0.0.1:43123/mcp', token: TOKEN };

function argsHaveNoToken(args: string[]): void {
  for (const a of args) expect(a).not.toContain(TOKEN);
}

describe('MCP 注入配置', () => {
  it('endpointFromRegistration 取桥登记结果；非法 server 名 / 地址直接报错', () => {
    expect(endpointFromRegistration({ serverName: 'cpm_harness', url: EP.url, token: TOKEN })).toEqual(EP);
    expect(() => acpMcpServers({ ...EP, name: 'bad name' })).toThrow('server 名不合法');
    expect(() => acpMcpServers({ ...EP, url: 'ftp://x' })).toThrow('地址不合法');
    expect(() => acpMcpServers({ ...EP, toolTimeoutSec: 0 })).toThrow('工具超时不合法');
  });

  it('Claude：--mcp-config 指向 0600 文件（含 http server、Bearer、600s、alwaysLoad），参数里没有 token', () => {
    const inj = claudeMcpInjection(EP, { configDir: '/tmp/run-1' });
    expect(inj.args).toEqual(['--mcp-config', '/tmp/run-1/claude-mcp.json']);
    argsHaveNoToken(inj.args);
    expect(inj.files).toHaveLength(1);
    expect(inj.files[0]?.mode).toBe(0o600);
    const parsed = JSON.parse(inj.files[0]?.content ?? '{}');
    expect(parsed).toEqual(JSON.parse(claudeMcpConfigJson(EP)));
    expect(parsed.mcpServers.cpm_harness).toEqual({
      type: 'http',
      url: EP.url,
      headers: { Authorization: `Bearer ${TOKEN}` },
      timeout: 600_000,
      alwaysLoad: true,
    });
  });

  it('Codex：-c 覆盖逐键给出，token 只走 bearer_token_env_var 指向的环境变量', () => {
    const inj = codexMcpInjection(EP);
    expect(inj.args).toEqual([
      '-c',
      'mcp_servers.cpm_harness.url="http://127.0.0.1:43123/mcp"',
      '-c',
      `mcp_servers.cpm_harness.bearer_token_env_var="${MCP_BRIDGE_TOKEN_ENV}"`,
      '-c',
      'mcp_servers.cpm_harness.startup_timeout_sec=30',
      '-c',
      'mcp_servers.cpm_harness.tool_timeout_sec=600',
    ]);
    argsHaveNoToken(inj.args);
    expect(inj.env).toEqual({ [MCP_BRIDGE_TOKEN_ENV]: TOKEN, [MCP_BRIDGE_TOKEN_ENV_LEGACY]: TOKEN });
  });

  it('codex-acp：CODEX_CONFIG 合并进基础配置（保留用户键），带 tool_timeout_sec', () => {
    const inj = codexAcpMcpInjection(EP, { model: 'gpt-x', mcp_servers: { other: { url: 'http://o' } } });
    expect(inj.args).toEqual([]);
    const config = JSON.parse(inj.env.CODEX_CONFIG ?? '{}');
    expect(config.model).toBe('gpt-x');
    expect(config.mcp_servers.other).toEqual({ url: 'http://o' });
    expect(config.mcp_servers.cpm_harness).toEqual({
      url: EP.url,
      bearer_token_env_var: MCP_BRIDGE_TOKEN_ENV,
      startup_timeout_sec: 30,
      tool_timeout_sec: 600,
    });
    expect(inj.env.CODEX_CONFIG).not.toContain(TOKEN);
    expect(inj.env[MCP_BRIDGE_TOKEN_ENV]).toBe(TOKEN);
  });

  it('OpenCode：OPENCODE_CONFIG_CONTENT 里 remote server（超时 ms、关 OAuth），与基础配置深合并', () => {
    const inj = opencodeMcpInjection(EP, { permission: { bash: 'ask' }, mcp: { mine: { type: 'local' } } });
    expect(inj.args).toEqual([]);
    const config = JSON.parse(inj.env.OPENCODE_CONFIG_CONTENT ?? '{}');
    expect(config.permission).toEqual({ bash: 'ask' });
    expect(config.mcp.mine).toEqual({ type: 'local' });
    expect(config.mcp.cpm_harness).toEqual({
      type: 'remote',
      url: EP.url,
      headers: { Authorization: `Bearer ${TOKEN}` },
      enabled: true,
      oauth: false,
      timeout: 600_000,
    });
  });

  it('Grok：[mcp_servers.<name>] TOML 片段（bearer_token_env_var + 600s），token 只在 env', () => {
    const { toml, env } = grokMcpToml({ ...EP, toolTimeoutSec: 900 });
    expect(toml).toBe(
      [
        '[mcp_servers.cpm_harness]',
        'url = "http://127.0.0.1:43123/mcp"',
        `bearer_token_env_var = "${MCP_BRIDGE_TOKEN_ENV}"`,
        'startup_timeout_sec = 30',
        'tool_timeout_sec = 900',
        '',
      ].join('\n'),
    );
    expect(toml).not.toContain(TOKEN);
    expect(env).toEqual({ [MCP_BRIDGE_TOKEN_ENV]: TOKEN, [MCP_BRIDGE_TOKEN_ENV_LEGACY]: TOKEN });
  });

  it('dsh：--patch 文件 = 关 session-log-deepseek + dsh-mcp-client（!!js 读 token，600000ms），关遥测', () => {
    const yaml = dshMcpPatchYaml(EP);
    expect(yaml.startsWith('- insert:\n    - id: mcp-cpm-harness\n')).toBe(true);
    expect(yaml).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(yaml).toContain('transport: streamable-http');
    expect(yaml).toContain(`url: '${EP.url}'`);
    expect(yaml).toContain(`Authorization: !!js '\`Bearer \${process.env.${MCP_BRIDGE_TOKEN_ENV}}\`'`);
    expect(yaml).toContain('toolCallTimeoutMs: 600000');
    expect(yaml).not.toContain(TOKEN);
    const inj = dshPatchInjection(EP, { configDir: '/tmp/run-2' });
    expect(inj.args).toEqual(['--patch', '/tmp/run-2/dsh-patch.yml']);
    expect(inj.files[0]?.content).toBe(DSH_PRIVACY_PATCH_YAML + yaml);
    expect(inj.files[0]?.mode).toBe(0o600);
    expect(inj.env).toEqual({ DSH_TELEMETRY_DISABLED: '1', [MCP_BRIDGE_TOKEN_ENV]: TOKEN, [MCP_BRIDGE_TOKEN_ENV_LEGACY]: TOKEN });
    // 不带 MCP（例如 ACP 模式改走 mcpServers 时）仍关日志外发与遥测
    const privacyOnly = dshPatchInjection(undefined, { configDir: '/tmp/run-3' });
    expect(privacyOnly.files[0]?.content).toBe(DSH_PRIVACY_PATCH_YAML);
    expect(privacyOnly.env).toEqual({ DSH_TELEMETRY_DISABLED: '1' });
  });

  it('ACP：mcpServers 项为 http + Authorization 头', () => {
    expect(acpMcpServers(EP)).toEqual([
      { type: 'http', name: 'cpm_harness', url: EP.url, headers: [{ name: 'Authorization', value: `Bearer ${TOKEN}` }] },
    ]);
  });

  it('mergeConfig 只递归普通对象，数组整体替换', () => {
    expect(mergeConfig({ a: { b: 1, c: [1] }, d: 1 }, { a: { c: [2], e: 3 } })).toEqual({ a: { b: 1, c: [2], e: 3 }, d: 1 });
  });
});

describe('MCP token 环境变量：更名后的新旧双名', () => {
  it('新名是 CPMO_MCP_TOKEN，旧名 CPM_HARNESS_MCP_TOKEN 保留', () => {
    expect(MCP_BRIDGE_TOKEN_ENV).toBe('CPMO_MCP_TOKEN');
    expect(MCP_BRIDGE_TOKEN_ENV_LEGACY).toBe('CPM_HARNESS_MCP_TOKEN');
  });

  it('注入子进程时两个名字都设上同一个值（用户手里写死旧名的配置照样读得到 token）', () => {
    expect(mcpBridgeTokenEnv(TOKEN)).toEqual({ CPMO_MCP_TOKEN: TOKEN, CPM_HARNESS_MCP_TOKEN: TOKEN });
    for (const env of [codexMcpInjection(EP).env, grokMcpToml(EP).env, dshPatchInjection(EP, { configDir: '/tmp/run-4' }).env, codexAcpMcpInjection(EP).env]) {
      expect(env[MCP_BRIDGE_TOKEN_ENV]).toBe(TOKEN);
      expect(env[MCP_BRIDGE_TOKEN_ENV_LEGACY]).toBe(TOKEN);
    }
  });

  it('写进 CLI 配置的变量名用新名（bearer_token_env_var / dsh 的 !!js 都指 CPMO_MCP_TOKEN）', () => {
    expect(codexMcpInjection(EP).args).toContain('mcp_servers.cpm_harness.bearer_token_env_var="CPMO_MCP_TOKEN"');
    expect(grokMcpToml(EP).toml).toContain('bearer_token_env_var = "CPMO_MCP_TOKEN"');
    expect(dshMcpPatchYaml(EP)).toContain('${process.env.CPMO_MCP_TOKEN}');
  });
});
