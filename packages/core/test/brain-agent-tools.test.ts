/**
 * 大脑的子智能体查询 / 管理工具（agent_status / agent_run_detail / cancel_agent）：参数校验、口语别名（cloud code / CloudX…）、
 * 输出格式（第一行一句话可直接转述、档位可用性与版本、跨任务的运行、本任务标记）、跨任务单独停止的发起方记录。
 * 档位全指测试替身（版本探测用 echo 脚本、运行用 fake-headless-cli.mjs），结果不依赖本机装了哪些 CLI。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { agentAliasDescription, resolveAgentProfileAlias, type AgentRunList } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import { clearAgentBinaryCache } from '../src/plugins/agent-runner/binaries';
import { configureLocalScanDeps } from '../src/plugins/agent-runner/local-scan';
import { formatAgentStatus } from '../src/plugins/agent-runner/status-report';
import { createAgentManagementTools } from '../src/plugins/brain/agent-tools';
import { BRAIN_TOOL_SWITCHES } from '../src/plugins/brain/tool-config';
import { BrainToolExecutor } from '../src/plugins/brain/tools';

const HEADLESS = path.resolve(__dirname, 'fixtures/fake-headless-cli.mjs');
const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  configureLocalScanDeps(undefined);
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 本机扫描的替身：一台装着 Claude 桌面应用、里面开着一个忙碌会话的机器（不碰真机进程表）。 */
const FAKE_CLAUDE_BIN = '/Users/u/Library/Application Support/Claude-3p/claude-code/2.1.280/claude.app/Contents/MacOS/claude';
const FAKE_PS = [
  '53109     1   1.2 03:28:40 Sat Oct  4 19:01:20 2026 /Applications/Claude.app/Contents/MacOS/Claude',
  `60026 53109   0.0    01:04 Sat Oct  4 22:28:56 2026 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- ${FAKE_CLAUDE_BIN} --output-format stream-json`,
  `60027 60026  24.0    01:04 Sat Oct  4 22:28:56 2026 ${FAKE_CLAUDE_BIN} --output-format stream-json --verbose --input-format stream-json`,
].join('\n');
function fakeLocalScan(root: string): void {
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.claude', 'sessions', '60027.json'),
    JSON.stringify({ pid: 60027, sessionId: 'c1c2', cwd: '/Users/u/code', startedAt: Date.now() - 64_000, kind: 'interactive', entrypoint: 'claude-desktop-3p', name: 'cpm-harness ACP任务查询', status: 'busy', statusUpdatedAt: Date.now() - 12_000 }),
  );
  configureLocalScanDeps({ ps: async () => FAKE_PS, lsof: async () => new Map(), home, selfPid: 4242, now: () => Date.now() });
}

async function setup(): Promise<{ ctx: Context; tools: BrainToolExecutor; bins: { claude: string; codex: string; runner: string } }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-agent-tools-'));
  tmpRoots.push(root);
  fakeLocalScan(root);
  const script = (name: string, body: string): string => {
    const bin = path.join(root, name);
    fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return bin;
  };
  const bins = {
    claude: script('claude', 'echo "2.1.281 (Claude Code)"'),
    codex: script('codex', 'echo "codex-cli 0.159.2"'),
    runner: script('fake-codex', `exec "${process.execPath}" "${HEADLESS}" "$@"`),
  };
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
  ctx.plugin(configCenterPlugin);
  ctx.plugin(agentRunnerPlugin);
  await ctx.start();
  contexts.push(ctx);
  const missing = (name: string): { binPath: string } => ({ binPath: `/nonexistent/${name}` });
  ctx.configCenter.set('agent-runner', 'profiles', {
    claude: { mode: 'interactive', binPath: bins.claude },
    codex: { enabled: false, binPath: bins.codex },
    grok: missing('grok'),
    opencode: missing('opencode'),
    openhands: missing('openhands'),
    dsh: missing('dsh'),
  });
  clearAgentBinaryCache();
  const tools = new BrainToolExecutor();
  for (const tool of createAgentManagementTools(ctx)) tools.register(tool, 'builtin');
  return { ctx, tools, bins };
}

const call = (tools: BrainToolExecutor, name: string, args: unknown, taskId = 'task-ask', sessionId = 'sess-ask') =>
  tools.execute(name, JSON.stringify(args), { taskId, sessionId, surface: 'background' }).then((result) => result.spoken);

describe('agent_status', () => {
  it('第一行一句话可直接转述：标明「CPM-o Desktop 派出的」口径，结尾接本机其它进程的摘要；档位逐条给模式 / 版本 / 原因；正文末尾有「本机其它进程」一节', async () => {
    const { tools } = await setup();
    const spoken = await call(tools, 'agent_status', {});
    const lines = spoken.split('\n');
    expect(lines[0]).toBe('一句话：CPM-o Desktop 派出的子智能体——Claude Code 可用、正在跑 0 个；Codex 未启用（本机已安装）。本机另有（非 CPM-o Desktop 派出）：Claude Code 1 个进程（1 个忙碌）。');
    expect(spoken).toContain('本机其它进程（非 CPM-o Desktop 派出，只能看、不能从这里停；数据来自进程表与各 CLI 的会话登记，不是 ACP 查询）：');
    expect(spoken).toContain('- Claude Code：1 个进程（1 个忙碌）——忙碌的：「cpm-harness ACP任务查询」（已运行 1 分 4 秒）');
    expect(spoken).toContain('- Codex：未启用，没有扫');
    expect(spoken).toContain('（逐个看：scan_local_agents；它们不归 CPM-o Desktop 管，cancel_agent 停不了。）');
    expect(spoken).toContain('- Claude Code（claude，默认）：已启用｜原生双向协议');
    expect(spoken).toContain('本机装了 claude，版本 2.1.281 (Claude Code)');
    expect(spoken).toContain('- Codex（codex）：未启用｜本机装了 codex，版本 codex-cli 0.159.2｜要用先在「能力」页 › 子智能体 开启');
    expect(spoken).toContain('- Grok（grok）：未启用｜本机没装');
    expect(spoken).toContain('- DeepSeek Harness（dsh）：未启用｜本机没装');
    expect(spoken).toContain('运行中 / 排队中（跨会话、跨后台任务）：无');
    expect(spoken).toContain('最近结束（无）：');
    expect(spoken).toContain('agent_run_detail(run_id)');
  });

  it('profile 认口语 / 误听说法（CloudX → codex、克劳德 → claude）；认不出、scope 不合法给参数错误；limit 收字符串数字', async () => {
    const { tools } = await setup();
    const codex = await call(tools, 'agent_status', { profile: 'CloudX' });
    expect(codex.split('\n')[0]).toBe('一句话：CPM-o Desktop 派出的子智能体——Codex 未启用。本机没有其它 Codex 进程在跑。');
    expect(codex).toContain('只看 codex');
    expect(codex).not.toContain('Claude Code（claude');
    expect((await call(tools, 'agent_status', { profile: '克劳德' })).split('\n')[0]).toBe('一句话：CPM-o Desktop 派出的子智能体——Claude Code 可用、正在跑 0 个。本机另有（非 CPM-o Desktop 派出）：Claude Code 1 个进程（1 个忙碌）。');
    expect(await call(tools, 'agent_status', { profile: 'Claude Code' })).toContain('只看 claude');
    expect(await call(tools, 'agent_status', { profile: 'gemini' })).toContain('[参数错误] agent_status：不认识的档位「gemini」');
    expect(await call(tools, 'agent_status', { scope: 'everything' })).toContain('[参数错误] agent_status');
    expect(await call(tools, 'agent_status', { limit: '3' })).toContain('一句话：');
  });

  it('描述里写清别名与「问状态就调我」；与 run_agent 共用开关', async () => {
    const { ctx } = await setup();
    const [status] = createAgentManagementTools(ctx);
    const description = status!.definition.function.description ?? '';
    for (const alias of ['cloud code', 'CloudCode', '克劳德扣的', 'CloudX', 'code X', 'codecs', '扣得克斯', '寇德克斯', 'open code', 'open hands', '格罗克']) expect(description).toContain(alias);
    expect(description).toContain('不要说查不到');
    expect(description).toContain('不是 ACP 查询');
    expect(BRAIN_TOOL_SWITCHES.agent_status).toBe('runAgentEnabled');
    expect(BRAIN_TOOL_SWITCHES.agent_run_detail).toBe('runAgentEnabled');
    expect(BRAIN_TOOL_SWITCHES.cancel_agent).toBe('runAgentEnabled');
    expect(BRAIN_TOOL_SWITCHES.scan_local_agents).toBe('runAgentEnabled');
  });
});

describe('scan_local_agents', () => {
  it('第一行一句话：本机另有多少进程、都不是 CPM-o Desktop 派出的；逐个给标题 / 忙闲 / 所在应用；数据来源写明不是 ACP', async () => {
    const { tools } = await setup();
    const spoken = await call(tools, 'scan_local_agents', {});
    const lines = spoken.split('\n');
    expect(lines[0]).toBe('一句话：本机另有（非 CPM-o Desktop 派出）：Claude Code 1 个进程（1 个忙碌）。这些都不是 CPM-o Desktop 派出的子智能体，只能看、不能从这里停。');
    expect(lines[1]).toBe('数据来源：本机进程表（ps） + Claude Code 会话登记（~/.claude/sessions）；不是 ACP 查询（ACP 没有列会话的能力）。');
    expect(spoken).toContain('- 忙碌｜「cpm-harness ACP任务查询」｜pid 60027｜Claude 桌面应用｜已运行 1 分 4 秒');
    expect(spoken).toContain('目录 /Users/u/code｜会话登记：busy，12 秒前更新');
    expect(spoken).toContain('Codex（codex）：未启用，没有扫');
  });

  it('profile 认口语说法并连未启用的一起扫；认不出给参数错误；include_disabled 把未启用档位也扫', async () => {
    const { tools } = await setup();
    const codex = await call(tools, 'scan_local_agents', { profile: 'CloudX' });
    expect(codex.split('\n')[0]).toBe('一句话：本机没有其它 Codex 进程在跑。这些都不是 CPM-o Desktop 派出的子智能体，只能看、不能从这里停。');
    expect(codex).not.toContain('Claude Code（claude）');
    expect(await call(tools, 'scan_local_agents', { profile: 'gemini' })).toContain('[参数错误] scan_local_agents：不认识的档位「gemini」');
    const all = await call(tools, 'scan_local_agents', { include_disabled: true, include_idle: false });
    expect(all).toContain('Codex（codex）：0 个进程');
    expect(all).not.toContain('未启用，没有扫');
  });

  it('描述写明：不限 CPM-o Desktop 派出、来自进程表与会话登记、停不了；进并行安全清单', async () => {
    const { ctx } = await setup();
    const scan = createAgentManagementTools(ctx).find((tool) => tool.definition.function.name === 'scan_local_agents')!;
    const description = scan.definition.function.description ?? '';
    expect(description).toContain('不限 CPM-o Desktop 派出的');
    expect(description).toContain('不是 ACP 查询');
    expect(description).toContain('cancel_agent 停不了');
    expect(description).toContain('CloudX');
  });
});

describe('跨任务查询、详情与单独停止', () => {
  it('别的任务派的运行看得到（scope=task 只看自己）；agent_run_detail 给时间线；cancel_agent 记下发起方与原因', async () => {
    const { ctx, tools, bins } = await setup();
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: bins.runner, env: { FAKE_SCENARIO: 'slow', FAKE_SLEEP_MS: '5000' } } });
    const running = ctx.agentRunner.run('把 docs 目录整理成索引', 'codex', { taskId: 'task-owner', sessionId: 'sess-owner' });
    const runId = await (async () => {
      for (let i = 0; i < 200; i += 1) {
        const run = ctx.agentRunner.listRuns().active[0];
        if (run?.status === 'running') return run.runId;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('没有跑起来');
    })();
    const all = await call(tools, 'agent_status', {});
    expect(all.split('\n')[0]).toContain('Codex 可用、正在跑 1 个');
    expect(all).toContain('运行中 / 排队中（跨会话、跨后台任务）：共 1 个');
    expect(all).toMatch(new RegExp(`- ${runId}｜Codex｜运行中 \\d+ 秒｜任务：把 docs 目录整理成索引｜所属：后台任务 task-owner（会话 sess-owner）`));
    expect(await call(tools, 'agent_status', { scope: 'task' })).toContain('运行中 / 排队中（只看本任务）：无');
    expect(await call(tools, 'agent_status', { scope: 'task' }, 'task-owner')).toContain('｜所属：本任务');

    const detail = await call(tools, 'agent_run_detail', { run_id: runId });
    expect(detail.split('\n')[0]).toMatch(new RegExp(`^\\[${runId}\\] Codex（codex）｜无头单轮｜策略 auto-all｜运行中，已运行 \\d+ 秒$`));
    expect(detail).toContain('任务：把 docs 目录整理成索引');
    expect(detail).toMatch(/进度（\d+ 条，旧→新）：\n- \d{2}:\d{2} 开始：Codex（headless）/);
    expect(detail).toContain('完整日志：');
    expect(await call(tools, 'agent_run_detail', { run_id: 'oops' })).toContain('[参数错误] agent_run_detail');
    expect(await call(tools, 'agent_run_detail', { run_id: 'ar_deadbeef' })).toContain('[未找到]');
    expect(await call(tools, 'cancel_agent', {})).toContain('[参数错误] cancel_agent');

    const stopped = await call(tools, 'cancel_agent', { run_id: runId, reason: '用户说不用整理了' });
    expect(stopped).toContain(`已停止 Codex 的 ${runId}`);
    expect(stopped).toContain('所属后台任务 task-owner 照常继续');
    const outcome = await running;
    expect(outcome.error).toContain('被单独停止（发起：后台任务 task-ask（会话 sess-ask）；原因：用户说不用整理了）');
    const after = await call(tools, 'agent_status', {});
    expect(after).toMatch(new RegExp(`- ${runId}｜Codex｜已取消｜用时 \\d+ 秒｜\\d{2}:\\d{2} 结束｜任务：把 docs 目录整理成索引｜原因：子智能体被单独停止`));
    expect(await call(tools, 'agent_run_detail', { run_id: runId })).toContain('停止：后台任务 task-ask（会话 sess-ask），原因：用户说不用整理了');
    expect(await call(tools, 'cancel_agent', { run_id: runId })).toContain('[未停止]');
  });
});

describe('别名表与格式化', () => {
  it('resolveAgentProfileAlias：规整后精确比，不做模糊匹配；自定义档位按名字认', () => {
    const known = [{ name: 'claude', label: 'Claude Code' }, { name: 'codex', label: 'Codex' }, { name: 'claude-gw', label: 'Claude Code' }];
    expect(resolveAgentProfileAlias('cloud code', known)).toBe('claude');
    expect(resolveAgentProfileAlias('Cloud-Code', known)).toBe('claude');
    expect(resolveAgentProfileAlias('克劳德扣的', known)).toBe('claude');
    expect(resolveAgentProfileAlias('code X', known)).toBe('codex');
    expect(resolveAgentProfileAlias('寇德克斯', known)).toBe('codex');
    expect(resolveAgentProfileAlias('claude-gw', known)).toBe('claude-gw');
    expect(resolveAgentProfileAlias('cloud', known)).toBeUndefined();
    expect(resolveAgentProfileAlias('格罗克', known)).toBeUndefined(); // grok 档位不存在
    expect(agentAliasDescription()).toContain('CloudX / code X / codecs / 扣得克斯 / 寇德克斯 → Codex（codex）');
  });

  it('formatAgentStatus：在等用户批准、排队位置、另一实例、旧版记录都写进对应的行', () => {
    const now = Date.UTC(2026, 9, 4, 7, 30);
    const list: AgentRunList = {
      maxConcurrent: 2,
      generatedAt: now,
      active: [
        { runId: 'ar_00000001', profile: 'claude', label: 'Claude Code', status: 'running', task: '修测试', taskId: 't1', createdAt: now - 90_000, startedAt: now - 80_000, durationMs: 80_000, waiting: { kind: 'approval', text: '执行命令（Bash：npm test）', since: now - 5_000 }, lastProgress: { at: now - 6_000, text: '调用 Bash：npm test' } },
        { runId: 'ar_00000002', profile: 'claude', label: 'Claude Code', status: 'queued', task: '写文档', taskId: 't2', sessionId: 's2', createdAt: now - 20_000, queueAhead: 1 },
        { runId: 'ar_00000003', profile: 'claude', label: 'Claude Code', status: 'running', task: '别处的', taskId: 't3', createdAt: now - 1_000, startedAt: now - 1_000, durationMs: 1_000, otherInstance: true },
      ],
      recent: [{ runId: 'run_0000000a', profile: 'codex', label: 'Codex', status: 'failed', task: '', taskId: 'old', createdAt: now - 3_600_000, endedAt: now - 3_590_000, durationMs: 10_000, error: '退出码 1', legacy: true }],
    };
    const status = { name: 'claude', driver: 'claude', label: 'Claude Code', enabled: true, builtin: true, isDefault: true, binPath: 'claude', mode: 'acp' as const, modeExplicit: false, approvals: true, questions: 'mcp' as const, modeSummary: '', viaNpx: true, found: true, installHint: '', adapter: { spec: '@agentclientprotocol/claude-agent-acp@0.85.0', version: '0.85.0', cached: true, downloadMb: 130 } };
    const text = formatAgentStatus([{ status, cliFound: true, cliVersion: '2.1.281', running: 2, queued: 1 }], list, { scope: 'all', currentTaskId: 't1', timeZone: 'Asia/Shanghai', now });
    expect(text.split('\n')[0]).toBe('一句话：CPM-o Desktop 派出的子智能体——Claude Code 可用、正在跑 2 个、排队 1 个。');
    expect(text).toContain('ACP（经适配器）｜适配器 @agentclientprotocol/claude-agent-acp@0.85.0 已缓存（不用联网）｜本机装了 claude，版本 2.1.281');
    expect(text).toContain('- ar_00000001｜Claude Code｜运行中 1 分 20 秒｜任务：修测试｜所属：本任务｜在等用户批准：执行命令（Bash：npm test）｜最新（15:29）：调用 Bash：npm test');
    expect(text).toContain('- ar_00000002｜Claude Code｜排队中 20 秒（前面还有 1 个）｜任务：写文档｜所属：后台任务 t2（会话 s2）');
    expect(text).toContain('在另一个 CPM-o Desktop 实例里运行（这里停不了）');
    expect(text).toContain('- run_0000000a｜Codex｜失败（旧版记录）｜用时 10 秒｜14:30 结束｜原因：退出码 1');
  });
});
