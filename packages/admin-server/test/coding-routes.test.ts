/**
 * Coding 前台管理接口（整栈 startServer + core 全部插件 + 假 ACP agent：core/test/fixtures/fake-acp-agent.mjs 的 coding 场景）：
 * 登记工作区的路径检查 → 界面新开会话 → agent 在仓库里跑完 → 会话 / 轮次 / 终端接手命令 → diff → 管理 WS 推 coding.event → 关闭 / 删除。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CODING_EVENT_FRAME, type CodingEvent, type CodingSession, type CodingSessionDetail } from '@cpmo/protocol';
import { startServer, type StartedServer } from '../src/index';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cpmh-coding-'));
const ENV_KEYS = ['CPM_DATA_DIR', 'CPM_DB_FILE'] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
process.env.CPM_DATA_DIR = path.join(ROOT, 'data');
process.env.CPM_DB_FILE = path.join(ROOT, 'data', 'harness.db');
fs.mkdirSync(process.env.CPM_DATA_DIR, { recursive: true });

const FIXTURE = path.resolve(__dirname, '../../core/test/fixtures/fake-acp-agent.mjs');
const servers: StartedServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.close();
  for (const server of servers.splice(0)) await server.close();
});

afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(ROOT, { recursive: true, force: true });
});

async function waitFor<T>(label: string, probe: () => Promise<T | undefined> | T | undefined, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function start(): Promise<{ base: string; repo: string; events: CodingEvent[] }> {
  const caseDir = fs.mkdtempSync(path.join(ROOT, 'case-'));
  const bin = path.join(caseDir, 'fake-acp');
  fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
  const repo = path.join(caseDir, 'demo-repo');
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'README.md'), '# demo\n');
  const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env: gitEnv });
  const configFile = path.join(caseDir, 'config.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      perception: { enabled: false },
      permission: { tier: 'hands-off' },
      'agent-runner': {
        defaultProfile: 'grok',
        profiles: { claude: { enabled: false }, grok: { enabled: true, binPath: bin, env: { FAKE_ACP_SCENARIO: 'coding', FAKE_ACP_RESUMABLE: 'sess-new-1' } } },
      },
    }),
  );
  const server = await startServer({ port: 0, host: '127.0.0.1', guard: false, appOptions: { dbPath: path.join(caseDir, 'harness.db'), workspacesRoot: path.join(caseDir, 'ws'), configFile } });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}/api/v1`;
  const events: CodingEvent[] = [];
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  sockets.push(socket);
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw)) as { type?: string; data?: CodingEvent };
    if (frame.type === CODING_EVENT_FRAME && frame.data !== undefined) events.push(frame.data);
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return { base, repo, events };
}

async function call<T = unknown>(base: string, method: string, route: string, body?: unknown): Promise<{ status: number; data: T; msg?: string }> {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await response.json()) as { data: T; msg?: string };
  return { status: response.status, data: json.data, ...(json.msg !== undefined ? { msg: json.msg } : {}) };
}

describe('coding 管理接口（整栈）', () => {
  it('登记工作区 → 界面新开会话 → agent 跑完 → 详情 / diff / WS 推送 → 关闭删除', async () => {
    const { base, repo, events } = await start();

    // 路径检查：相对路径 / 不存在 400；首个工作区自动成为当前工作区；重复登记 400
    expect((await call(base, 'POST', '/coding/workspaces', { path: 'relative/dir' })).status).toBe(400);
    expect((await call(base, 'POST', '/coding/workspaces', { path: path.join(repo, 'missing') })).status).toBe(400);
    const created = await call<{ workspace: { id: string; kind: string; name: string } }>(base, 'POST', '/coding/workspaces', { path: repo, aliases: ['演示'] });
    expect(created.status).toBe(200);
    expect(created.data.workspace).toMatchObject({ kind: 'git', name: 'demo-repo' });
    const workspaceId = created.data.workspace.id;
    expect((await call(base, 'POST', '/coding/workspaces', { path: repo })).status).toBe(400);
    const state = await call<{ currentWorkspaceId?: string; profiles: Array<{ name: string; isDefault: boolean }> }>(base, 'GET', '/coding/state');
    expect(state.data.currentWorkspaceId).toBe(workspaceId);
    expect(state.data.profiles).toEqual([expect.objectContaining({ name: 'grok', isDefault: true })]);

    // 选工作区的目录浏览：列出上一级里的仓库（已登记、是 git），不存在 400
    const browse = await call<{ path: string; entries: Array<{ name: string; git: boolean; registered: boolean }>; shortcuts: Array<{ key: string }> }>(
      base, 'GET', `/coding/browse?path=${encodeURIComponent(path.dirname(repo))}`,
    );
    expect(browse.status).toBe(200);
    expect(browse.data.entries.find((entry) => entry.name === 'demo-repo')).toMatchObject({ git: true, registered: true });
    expect(browse.data.shortcuts[0]?.key).toBe('home');
    expect((await call(base, 'GET', `/coding/browse?path=${encodeURIComponent(path.join(repo, 'missing'))}`)).status).toBe(400);

    // 参数守卫
    expect((await call(base, 'GET', '/coding/sessions/..%2Fetc')).status).toBe(400);
    expect((await call(base, 'GET', '/coding/sessions/cs_missing')).status).toBe(404);
    expect((await call(base, 'POST', '/coding/sessions', { workspaceId: 'ws_missing' })).status).toBe(400);

    // 界面新开会话：直接交给 agent 跑
    const opened = await call<{ taskId: string; sessionId?: string }>(base, 'POST', '/coding/sessions', { message: '给 README 加一节安装说明', workspaceId });
    expect(opened.status).toBe(200);
    const session = await waitFor('会话跑完', async () => {
      const list = await call<{ sessions: CodingSession[] }>(base, 'GET', '/coding/sessions');
      const first = list.data.sessions[0];
      return first !== undefined && first.status === 'idle' ? first : undefined;
    });
    expect(session).toMatchObject({ workspaceId, profile: 'grok', isolation: 'direct', providerSessionId: 'sess-new-1', lastSummary: 'README 加好了安装说明，不需要你再做什么。' });
    expect(session.cwd).toBe(fs.realpathSync(repo));

    const detail = await call<CodingSessionDetail>(base, 'GET', `/coding/sessions/${session.id}`);
    expect(detail.data.turns).toHaveLength(1);

    // 一轮的过程时间线（从运行日志的 ACP session/update 还原）：未知轮次 404、id 不合法 400
    const timeline = await call<{ turnId: string; items: Array<{ kind: string }> }>(base, 'GET', `/coding/sessions/${session.id}/turns/${detail.data.turns[0]!.id}/timeline`);
    expect(timeline.status).toBe(200);
    expect(timeline.data.turnId).toBe(detail.data.turns[0]!.id);
    expect(timeline.data.items.some((item) => item.kind === 'message')).toBe(true);
    expect((await call(base, 'GET', `/coding/sessions/${session.id}/turns/ct_missing/timeline`)).status).toBe(404);
    expect((await call(base, 'GET', `/coding/sessions/${session.id}/turns/..%2Fx/timeline`)).status).toBe(400);

    // 通话接续链：不存在的通话 404、id 不合法 400（有通话时的链由 core coding-continue-call.test.ts 覆盖）
    expect((await call(base, 'GET', '/coding/calls/sess_missing/chain')).status).toBe(404);
    expect((await call(base, 'GET', '/coding/calls/..%2Fx/chain')).status).toBe(400);

    // 右侧开着的会话（focus）：不存在 404，null = 关了，参数不对 400
    expect((await call(base, 'POST', '/coding/focus', { sessionId: session.id })).status).toBe(200);
    expect((await call(base, 'POST', '/coding/focus', { sessionId: 'cs_missing' })).status).toBe(404);
    expect((await call(base, 'POST', '/coding/focus', { sessionId: null })).status).toBe(200);
    expect((await call(base, 'POST', '/coding/focus', {})).status).toBe(400);
    expect(detail.data.turns[0]).toMatchObject({ status: 'done', source: 'ui' });
    expect(detail.data.takeover?.command).toBe(`cd '${fs.realpathSync(repo)}' && grok --resume sess-new-1`);
    expect(fs.existsSync(path.join(repo, '.cpm-agent'))).toBe(false);

    // diff：相对 HEAD 的改动 + 未跟踪文件
    fs.appendFileSync(path.join(repo, 'README.md'), '\n## 安装\n');
    fs.writeFileSync(path.join(repo, 'NEW.md'), 'x');
    const diff = await call<{ available: boolean; stat: string; patch: string; untracked: string[] }>(base, 'GET', `/coding/sessions/${session.id}/diff`);
    expect(diff.data.available).toBe(true);
    expect(diff.data.patch).toContain('+## 安装');
    expect(diff.data.untracked).toContain('NEW.md');

    // Agent 会话：新开一个同种 agent（newAgent）→ 设回第一个为当前；不存在的 404、id 不合法 400；不在 worktree 的会话合并 409
    const agentOne = detail.data.session.agentSessionList[0]!;
    expect(agentOne).toMatchObject({ profile: 'grok', label: 'Grok', ordinal: 1 });
    const fresh = await call<{ taskId: string }>(base, 'POST', `/coding/sessions/${session.id}/send`, { message: '从头再看一遍', newAgent: 'grok' });
    expect(fresh.status).toBe(200);
    const two = await waitFor('第二个 Agent 会话跑完', async () => {
      const current = await call<CodingSessionDetail>(base, 'GET', `/coding/sessions/${session.id}`);
      return current.data.session.status === 'idle' && current.data.session.agentSessionList.length === 2 ? current.data : undefined;
    });
    expect(two.session.agentSessionList.map((item) => item.label)).toEqual(['Grok #1', 'Grok #2']);
    expect(two.session.currentAgentSessionId).toBe(two.session.agentSessionList[1]!.id);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/agents/${agentOne.id}/current`)).status).toBe(200);
    expect((await call<CodingSessionDetail>(base, 'GET', `/coding/sessions/${session.id}`)).data.session.currentAgentSessionId).toBe(agentOne.id);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/agents/as_missing/current`)).status).toBe(404);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/agents/..%2Fx/current`)).status).toBe(400);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/send`, { message: 'x', agentSessionId: 'as_missing' })).status).toBe(404);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/merge`)).status).toBe(409);
    expect((await call(base, 'POST', '/coding/sessions/cs_missing/merge')).status).toBe(404);

    // 管理 WS 推了工作区与会话变更
    expect(events.some((event) => event.type === 'workspaces')).toBe(true);
    expect(events.some((event) => event.type === 'session' && event.session.id === session.id && event.session.status === 'working')).toBe(true);
    expect(events.some((event) => event.type === 'turn' && event.turn.status === 'done')).toBe(true);

    // 没在跑时停止 409；关闭后不再自动续接；删除
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/stop`)).status).toBe(409);
    expect((await call(base, 'POST', `/coding/sessions/${session.id}/close`, {})).status).toBe(200);
    const closed = await call<CodingSessionDetail>(base, 'GET', `/coding/sessions/${session.id}`);
    expect(closed.data.session.status).toBe('closed');
    expect((await call(base, 'DELETE', `/coding/sessions/${session.id}`)).status).toBe(200);
    expect((await call(base, 'GET', `/coding/sessions/${session.id}`)).status).toBe(404);
    expect((await call(base, 'DELETE', `/coding/workspaces/${workspaceId}`)).status).toBe(200);
    expect((await call<{ workspaces: unknown[] }>(base, 'GET', '/coding/state')).data.workspaces).toHaveLength(0);
  }, 60_000);
});
