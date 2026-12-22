/**
 * 本机 CLI 进程扫描（local-scan.ts / local-scan-report.ts）：进程表解析、按可执行文件区认进程（包装进程 / grep 不算）、
 * 父进程链宿主与「自己派出的」识别、Claude Code 会话登记（忙闲 / 标题 / 目录）、Codex 会话记录（桌面服务线程数 / CLI 对应）、
 * 文本输出口径（非 CPM-o Desktop 派出、不是 ACP 查询）。全部用注入的 ps / lsof 与临时 HOME，不碰真机。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  executableRegion,
  hostLabel,
  matchDriver,
  parseEtime,
  parseLsofOutput,
  parsePsTable,
  scanLocalAgents,
  type LocalScanDeps,
  type LocalScanProfile,
} from '../src/plugins/agent-runner/local-scan';
import { formatLocalAgentScan, localScanHeadline, localScanSectionLines } from '../src/plugins/agent-runner/local-scan-report';

const NOW = new Date('2026-10-04T22:30:00+08:00').getTime();
const tmpRoots: string[] = [];
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const CLAUDE_BIN = '/Users/u/Library/Application Support/Claude-3p/claude-code/2.1.280/claude.app/Contents/MacOS/claude';
const PS_FIXTURE = [
  '    1     0   0.0 10-01:02:03 Thu Sep 24 21:27:57 2026 /sbin/launchd',
  '53109     1   1.2 03:28:40 Sat Oct  4 19:01:20 2026 /Applications/Claude.app/Contents/MacOS/Claude',
  ` 2084 53109   0.0 01:53:44 Sat Oct  4 20:36:16 2026 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- ${CLAUDE_BIN} --output-format stream-json`,
  ` 2085  2084   0.3 01:53:44 Sat Oct  4 20:36:16 2026 ${CLAUDE_BIN} --output-format stream-json --verbose --input-format stream-json`,
  `60026 53109   0.0    01:04 Sat Oct  4 22:28:56 2026 /Applications/Claude.app/Contents/Helpers/disclaimer --pgroup -- ${CLAUDE_BIN} --output-format stream-json`,
  `60027 60026  24.0    01:04 Sat Oct  4 22:28:56 2026 ${CLAUDE_BIN} --output-format stream-json --verbose --input-format stream-json`,
  ' 7001   700   0.0    12:00 Sat Oct  4 22:18:00 2026 grep -F /MacOS/claude --output-format',
  '  700   699   0.0 02:00:00 Sat Oct  4 20:30:00 2026 -zsh',
  '  699   698   0.0 02:00:00 Sat Oct  4 20:30:00 2026 login -pf u',
  '  698     1   0.0 02:00:00 Sat Oct  4 20:30:00 2026 /Applications/iTerm.app/Contents/MacOS/iTerm2',
  ' 7100   700   9.5    05:00 Sat Oct  4 22:25:00 2026 node /Users/u/.nvm/versions/node/v22/lib/node_modules/@anthropic-ai/claude-code/cli.js -p 做点事',
  ' 6141     1   0.0 02-22:21:33 Thu Oct  2 00:08:27 2026 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
  ' 6438  6141   0.0 02-22:21:29 Thu Oct  2 00:08:31 2026 /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c features.code_mode_host=true app-server --analytics-default-enabled',
  ' 6433  6141   0.0 02-22:21:31 Thu Oct  2 00:08:29 2026 /Applications/ChatGPT.app/Contents/Frameworks/Codex Framework.framework/Helpers/Codex (Renderer).app/Contents/MacOS/Codex (Renderer) --type=renderer',
  ' 8800   700   0.0    03:00 Sat Oct  4 22:27:00 2026 /opt/homebrew/bin/codex exec --json 整理一下',
  ' 9000  4242   0.0    00:30 Sat Oct  4 22:29:30 2026 node /Users/u/.npm/_npx/abc/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js',
  ' 9001  9000   2.0    00:30 Sat Oct  4 22:29:30 2026 /opt/homebrew/bin/claude --output-format stream-json',
  ' 4242   100   0.0 01:00:00 Sat Oct  4 21:30:00 2026 node /Users/u/code/cpm-harness/packages/core/dist/index.js',
  ' 4300   700   0.0    02:00 Sat Oct  4 22:28:00 2026 /usr/local/bin/opencode acp',
].join('\n');

const PROFILES: LocalScanProfile[] = [
  { name: 'claude', label: 'Claude Code', driver: 'claude', binPath: 'claude', enabled: true },
  { name: 'codex', label: 'Codex', driver: 'codex', binPath: 'codex', enabled: true },
  { name: 'opencode', label: 'OpenCode', driver: 'opencode', binPath: 'opencode', enabled: false },
  { name: 'grok', label: 'Grok', driver: 'grok', binPath: 'grok', enabled: true },
];

function makeHome(options: { claudeSessions?: Array<Record<string, unknown>>; codexRollouts?: Array<{ name: string; lines: unknown[]; ageMs?: number }> } = {}): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-local-scan-'));
  tmpRoots.push(home);
  if (options.claudeSessions !== undefined) {
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    for (const session of options.claudeSessions) fs.writeFileSync(path.join(dir, `${String(session.pid)}.json`), JSON.stringify(session));
    fs.writeFileSync(path.join(dir, '12410.deadbeef.key'), 'not json');
  }
  if (options.codexRollouts !== undefined) {
    const dir = path.join(home, '.codex', 'sessions', '2026', '10', '04');
    fs.mkdirSync(dir, { recursive: true });
    for (const rollout of options.codexRollouts) {
      const file = path.join(dir, rollout.name);
      fs.writeFileSync(file, rollout.lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
      const at = new Date(NOW - (rollout.ageMs ?? 60_000));
      fs.utimesSync(file, at, at);
    }
  }
  return home;
}

function deps(home: string, overrides: Partial<LocalScanDeps> = {}): LocalScanDeps {
  return {
    ps: async () => PS_FIXTURE,
    lsof: async () => new Map(),
    home,
    selfPid: 4242,
    now: () => NOW,
    ...overrides,
  };
}

const rolloutMeta = (id: string, cwd: string, originator: string) => ({ timestamp: '2026-10-04T14:16:37.561Z', type: 'session_meta', payload: { id, cwd, originator, cli_version: '0.159.2' } });
const rolloutEvent = (type: string) => ({ timestamp: '2026-10-04T14:20:00.000Z', type: 'event_msg', payload: { type } });

describe('进程表解析与认进程', () => {
  it('ps 行解析：pid / ppid / CPU / etime（含 dd-hh:mm:ss）/ 启动时刻 / 带空格路径的命令行', () => {
    const table = parsePsTable(PS_FIXTURE);
    expect(table.get(2085)?.command).toBe(`${CLAUDE_BIN} --output-format stream-json --verbose --input-format stream-json`);
    expect(table.get(2085)?.ppid).toBe(2084);
    expect(table.get(60027)?.cpuPercent).toBe(24);
    expect(table.get(60027)?.elapsedMs).toBe(64_000);
    expect(table.get(6438)?.elapsedMs).toBe(((2 * 24 + 22) * 60 + 21) * 60_000 + 29_000);
    expect(parseEtime('1-02:03:04')).toBe(((26 * 60 + 3) * 60 + 4) * 1000);
    expect(parseEtime('bad')).toBeUndefined();
  });

  it('可执行文件区：第一个选项之前（Application Support 这种带空格的路径完整保留）；包装进程 / grep 不算 claude', () => {
    expect(executableRegion(`${CLAUDE_BIN} --output-format stream-json`)).toBe(CLAUDE_BIN);
    expect(executableRegion('disclaimer --pgroup -- /x/claude --a')).toBe('disclaimer');
    expect(matchDriver(`${CLAUDE_BIN} --output-format stream-json`, 'claude', 'claude').matched).toBe(true);
    expect(matchDriver(`disclaimer --pgroup -- ${CLAUDE_BIN} --output-format`, 'claude', 'claude').matched).toBe(false);
    expect(matchDriver('grep -F /MacOS/claude --output-format', 'claude', 'claude').matched).toBe(false);
    expect(matchDriver('node /x/@anthropic-ai/claude-code/cli.js -p hi', 'claude', 'claude').matched).toBe(true);
    expect(matchDriver('node /x/@agentclientprotocol/claude-agent-acp/dist/index.js', 'claude', 'claude')).toEqual({ matched: true, adapter: true });
    expect(matchDriver('/Applications/ChatGPT.app/.../MacOS/Codex (Renderer) --type=renderer', 'codex', 'codex').matched).toBe(false);
    expect(matchDriver('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex -c x app-server', 'codex', 'codex').matched).toBe(true);
    expect(matchDriver('/opt/homebrew/bin/codex exec --json 整理', 'codex', 'codex').matched).toBe(true);
    expect(matchDriver('/usr/local/bin/my-agent run', 'generic', '/usr/local/bin/my-agent').matched).toBe(true);
    expect(matchDriver('/usr/local/bin/other run', 'generic', '/usr/local/bin/my-agent').matched).toBe(false);
  });

  it('宿主：父进程链里认桌面应用 / 终端；lsof -F pfn 解析出 cwd 与打开的文件', () => {
    const table = parsePsTable(PS_FIXTURE);
    const chain = (pid: number) => {
      const out = [];
      let current = table.get(pid)?.ppid;
      while (current !== undefined && current > 1 && out.length < 8) {
        const parent = table.get(current);
        if (parent === undefined) break;
        out.push(parent);
        current = parent.ppid;
      }
      return out;
    };
    expect(hostLabel(chain(2085))).toBe('Claude 桌面应用');
    expect(hostLabel(chain(7100))).toBe('终端（iTerm2）');
    expect(hostLabel(chain(6438))).toBe('ChatGPT 应用');
    const parsed = parseLsofOutput(['p8800', 'fcwd', 'n/Users/u/proj', 'f3', 'n/Users/u/.codex/sessions/2026/10/04/rollout-a.jsonl', 'ftxt', 'n/opt/homebrew/bin/codex', 'p8801', 'fcwd', 'n/tmp'].join('\n'));
    expect(parsed.get(8800)).toEqual({ cwd: '/Users/u/proj', files: ['/Users/u/.codex/sessions/2026/10/04/rollout-a.jsonl'] });
    expect(parsed.get(8801)?.cwd).toBe('/tmp');
  });
});

describe('scanLocalAgents', () => {
  it('Claude Code：桌面会话按登记给忙闲 / 标题 / 目录；终端里的 cli 没登记按 CPU 推断；CPM-o Desktop 自己派出的只计数；未启用的档位不扫', async () => {
    const home = makeHome({
      claudeSessions: [
        { pid: 2085, sessionId: 's-1', cwd: '/Users/u/code', startedAt: NOW - 6_824_000, kind: 'interactive', entrypoint: 'claude-desktop-3p', name: '清理镜像', status: 'idle', statusUpdatedAt: NOW - 600_000 },
        { pid: 60027, sessionId: 's-2', cwd: '/Users/u/code', startedAt: NOW - 64_000, kind: 'interactive', entrypoint: 'claude-desktop-3p', name: 'cpm-harness ACP任务查询', status: 'busy', statusUpdatedAt: NOW - 12_000 },
        { pid: 424242, sessionId: 's-dead', cwd: '/tmp', name: '已经退出的', status: 'busy' },
      ],
    });
    const scan = await scanLocalAgents(PROFILES, {}, deps(home));
    const claude = scan.profiles.find((profile) => profile.name === 'claude')!;
    expect(claude.scanned).toBe(true);
    expect(claude.processes.map((item) => item.pid)).toEqual([7100, 60027, 2085]); // 忙碌（跑得久的在前）→ 空闲
    expect(claude.busy).toBe(2);
    expect(claude.idle).toBe(1);
    const busy = claude.processes[1]!;
    expect(busy).toMatchObject({ kind: 'desktop-session', activity: 'busy', title: 'cpm-harness ACP任务查询', cwd: '/Users/u/code', host: 'Claude 桌面应用', sessionId: 's-2' });
    expect(busy.activityBasis).toBe('会话登记：busy，12 秒前更新');
    expect(claude.processes[0]).toMatchObject({ pid: 7100, kind: 'cli', activity: 'busy', host: '终端（iTerm2）' });
    expect(claude.processes[0]!.activityBasis).toContain('按 CPU 占用推断');
    expect(claude.processes[2]).toMatchObject({ pid: 2085, activity: 'idle', title: '清理镜像' });
    // 9000（适配器）/ 9001（它起的 claude）的父链里有 CPM-o Desktop 自己（4242）：只计数
    expect(scan.ownProcesses).toBe(2);
    expect(scan.profiles.find((profile) => profile.name === 'opencode')).toMatchObject({ scanned: false, processes: [] });
    expect(scan.profiles.find((profile) => profile.name === 'grok')).toMatchObject({ scanned: true, processes: [], busy: 0 });
    expect(scan.sources).toEqual(['本机进程表（ps）', 'Claude Code 会话登记（~/.claude/sessions）', 'Codex 会话记录（~/.codex/sessions）']);
    expect(scan.problems).toEqual([]);
  });

  it('Codex：桌面应用服务进程按会话记录数线程；命令行 codex 经 lsof 打开的记录文件对应、给出回合状态；对不上进程的进行中记录进说明', async () => {
    const home = makeHome({
      codexRollouts: [
        { name: 'rollout-2026-10-04T22-00-00-desk1.jsonl', lines: [rolloutMeta('desk1', '/Users/u/Documents/Codex/a', 'Codex Desktop'), rolloutEvent('task_started')] },
        { name: 'rollout-2026-10-04T21-00-00-desk2.jsonl', lines: [rolloutMeta('desk2', '/Users/u/Documents/Codex/b', 'Codex Desktop'), rolloutEvent('task_started'), rolloutEvent('task_complete')] },
        { name: 'rollout-2026-10-04T22-27-00-cli1.jsonl', lines: [rolloutMeta('cli1', '/Users/u/proj', 'codex_cli_rs'), rolloutEvent('task_started')] },
        { name: 'rollout-2026-10-04T22-10-00-cli2.jsonl', lines: [rolloutMeta('cli2', '/Users/u/other', 'codex_cli_rs'), rolloutEvent('task_started')] },
        { name: 'rollout-2026-10-03T10-00-00-old.jsonl', lines: [rolloutMeta('old', '/x', 'Codex Desktop'), rolloutEvent('task_started')], ageMs: 30 * 60 * 60 * 1000 },
      ],
    });
    const cliRollout = path.join(home, '.codex', 'sessions', '2026', '10', '04', 'rollout-2026-10-04T22-27-00-cli1.jsonl');
    const scan = await scanLocalAgents(PROFILES, { profile: 'codex' }, deps(home, { lsof: async (pids) => new Map(pids.map((pid) => [pid, pid === 8800 ? { cwd: '/Users/u/proj', files: [cliRollout] } : { files: [] }])) }));
    expect(scan.profiles.map((profile) => profile.name)).toEqual(['codex']);
    const codex = scan.profiles[0]!;
    expect(codex.processes.map((item) => item.pid)).toEqual([6438, 8800]);
    expect(codex.processes[0]).toMatchObject({ kind: 'desktop-service', activity: 'busy', host: 'ChatGPT 应用', threads: { running: 1, recent: 2 } });
    expect(codex.processes[1]).toMatchObject({ kind: 'cli', activity: 'busy', cwd: '/Users/u/proj', sessionId: 'cli1', host: '终端（iTerm2）' });
    expect(codex.processes[1]!.activityBasis).toContain('有未结束的回合');
    expect(codex.notes).toEqual(['另有 1 条命令行会话记录显示有未结束的回合，但对不上任何进程（可能已被强杀，记录没来得及收尾）']);
  });

  it('ps 不可用：不抛，problems 里说明；limit 截断并计 omitted；指名未启用的档位也扫', async () => {
    const home = makeHome();
    const failed = await scanLocalAgents(PROFILES, {}, deps(home, { ps: async () => { throw new Error('spawn ps ENOENT'); } }));
    expect(failed.problems[0]).toContain('进程表不可用（ps）');
    expect(failed.profiles.every((profile) => profile.processes.length === 0)).toBe(true);
    const limited = await scanLocalAgents(PROFILES, { limit: 1 }, deps(home));
    const claude = limited.profiles.find((profile) => profile.name === 'claude')!;
    expect(claude.processes).toHaveLength(1);
    expect(claude.omitted).toBe(2);
    const opencode = await scanLocalAgents(PROFILES, { profile: 'opencode' }, deps(home));
    expect(opencode.profiles[0]).toMatchObject({ name: 'opencode', scanned: true });
    expect(opencode.profiles[0]!.processes[0]).toMatchObject({ pid: 4300, kind: 'cli' });
  });
});

describe('文本输出', () => {
  it('一句话钉死口径：非 CPM-o Desktop 派出、不是 ACP 查询；agent_status 的尾巴与小节；忙碌的点名', async () => {
    const home = makeHome({
      claudeSessions: [
        { pid: 60027, cwd: '/Users/u/code', startedAt: NOW - 64_000, entrypoint: 'claude-desktop-3p', name: 'cpm-harness ACP任务查询', status: 'busy', statusUpdatedAt: NOW - 12_000 },
        { pid: 2085, cwd: '/Users/u/code', entrypoint: 'claude-desktop-3p', name: '清理镜像', status: 'idle', statusUpdatedAt: NOW - 600_000 },
      ],
      codexRollouts: [{ name: 'rollout-2026-10-04T22-00-00-desk1.jsonl', lines: [rolloutMeta('desk1', '/x', 'Codex Desktop'), rolloutEvent('task_complete')] }],
    });
    const scan = await scanLocalAgents(PROFILES, {}, deps(home));
    expect(localScanHeadline(scan)).toBe('本机另有（非 CPM-o Desktop 派出）：Claude Code 3 个进程（2 个忙碌、1 个空闲）；Codex 2 个进程（1 个空闲、1 个忙闲不明）');
    const section = localScanSectionLines(scan);
    expect(section[0]).toContain('不是 ACP 查询');
    expect(section.find((line) => line.startsWith('- Claude Code'))).toBe('- Claude Code：3 个进程（2 个忙碌、1 个空闲）——忙碌的：pid 7100（已运行 5 分 0 秒）、「cpm-harness ACP任务查询」（已运行 1 分 4 秒）');
    expect(section.find((line) => line.startsWith('- Codex'))).toContain('桌面应用服务进程：0 个线程在跑');
    expect(section.find((line) => line.startsWith('- OpenCode'))).toBe('- OpenCode：未启用，没有扫');
    const full = formatLocalAgentScan(scan, { now: NOW, timeZone: 'Asia/Shanghai' });
    const lines = full.split('\n');
    expect(lines[0]).toBe('一句话：本机另有（非 CPM-o Desktop 派出）：Claude Code 3 个进程（2 个忙碌、1 个空闲）；Codex 2 个进程（1 个空闲、1 个忙闲不明）。这些都不是 CPM-o Desktop 派出的子智能体，只能看、不能从这里停。');
    expect(lines[1]).toBe('数据来源：本机进程表（ps） + Claude Code 会话登记（~/.claude/sessions） + Codex 会话记录（~/.codex/sessions）；不是 ACP 查询（ACP 没有列会话的能力）。');
    expect(full).toContain('- 忙碌｜「cpm-harness ACP任务查询」｜pid 60027｜Claude 桌面应用｜已运行 1 分 4 秒（22:28 起）｜目录 /Users/u/code｜会话登记：busy，12 秒前更新');
    expect(full).toContain('- 服务进程｜pid 6438｜ChatGPT 应用｜');
    expect(full).toContain('线程：0 个在跑 / 最近 24 小时 1 个会话');
    expect(full).toContain('（CPM-o Desktop 自己派出的子智能体进程 2 个没重复列，见 agent_status。）');
    const busyOnly = formatLocalAgentScan(scan, { now: NOW, includeIdle: false });
    expect(busyOnly).not.toContain('「清理镜像」');
    expect(busyOnly).toContain('1 个空闲的没列');
  });

  it('什么都没扫到 / 全未启用', async () => {
    const home = makeHome();
    const none = await scanLocalAgents(PROFILES, {}, deps(home, { ps: async () => '' }));
    expect(localScanHeadline(none)).toBe('本机没有其它 Claude Code / Codex / Grok 进程在跑');
    const disabled = await scanLocalAgents(PROFILES.map((profile) => ({ ...profile, enabled: false })), {}, deps(home, { ps: async () => '' }));
    expect(localScanHeadline(disabled)).toBe('');
    expect(formatLocalAgentScan(disabled).split('\n')[0]).toBe('一句话：没有扫到可查的档位（都未启用）。');
  });
});
