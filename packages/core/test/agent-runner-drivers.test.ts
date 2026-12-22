/**
 * 子智能体驱动单测（纯函数层）：六个 CLI 的参数构造（模式 / 策略 / 模型 / 续接 / MCP 注入）与逐行解析
 * （各家真实 JSONL 形状 → AgentEvent），档位合并 / 推断、策略映射、模式判定、风险判定、结果格式化。
 */
import { describe, expect, it } from 'vitest';
import { AGENT_DRIVERS } from '../src/plugins/agent-runner/drivers';
import { classifyRisk, collectPaths, escalateRisk } from '../src/plugins/agent-runner/drivers/common';
import type { AgentSession, AgentSessionInput, AgentSessionIO } from '../src/plugins/agent-runner/drivers/types';
import {
  effectiveAgentProfiles,
  inferAgentDriver,
  policyForTier,
  resolveAgentMode,
  resolveAgentPolicy,
} from '../src/plugins/agent-runner/profiles';
import { formatRunAgentReport, RUN_AGENT_RESULT_MAX_BYTES } from '../src/plugins/agent-runner/report';
import type { AgentEvent } from '../src/plugins/agent-runner/types';

const MCP = { name: 'cpm_harness', url: 'http://127.0.0.1:4567/mcp', token: 'cpmmcp_test_token_value' };

function input(overrides: Partial<AgentSessionInput> = {}): AgentSessionInput {
  return { mode: 'headless', task: '写个 hello world', cwd: '/ws/t1', policy: 'workspace-auto', extraArgs: [], env: {}, configDir: '/ws/t1/.cpm-agent/ar_1', ...overrides };
}

function fakeIo(): { io: AgentSessionIO; events: AgentEvent[]; written: string[] } {
  const events: AgentEvent[] = [];
  const written: string[] = [];
  const io: AgentSessionIO = {
    writeLine: (line) => {
      written.push(line);
      return true;
    },
    endInput: () => undefined,
    emit: (event) => events.push(event),
    ask: async () => ({ values: [], freeText: '', deferred: true }),
    authorize: async () => 'deny',
    note: () => undefined,
    signal: new AbortController().signal,
  };
  return { io, events, written };
}

function feed(session: AgentSession, lines: Array<string | Record<string, unknown>>): AgentEvent[] {
  const { io, events } = fakeIo();
  for (const line of lines) session.onStdout(typeof line === 'string' ? line : JSON.stringify(line), io);
  session.finish?.(io);
  return events;
}

describe('claude 驱动', () => {
  const driver = AGENT_DRIVERS.claude;

  it('interactive：stream-json 双向 + --permission-prompt-tool stdio；--mcp-config 紧跟 -p；不用 bypassPermissions', () => {
    const session = driver.createSession(input({ mode: 'interactive', policy: 'auto-all', mcp: MCP, model: 'opus', resumeSessionId: 's-1', extraArgs: ['--effort', 'high'] }));
    const { args } = session.launch;
    expect(args.slice(0, 3)).toEqual(['-p', '--mcp-config', '/ws/t1/.cpm-agent/ar_1/claude-mcp.json']);
    expect(args).toEqual(expect.arrayContaining(['--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio']));
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    expect(args.join(' ')).not.toContain('bypassPermissions');
    expect(args.join(' ')).not.toContain('dangerously');
    expect(args.slice(-4)).toEqual(['--model=opus', '--resume=s-1', '--effort', 'high']);
    expect(args.join(' ')).toContain('--setting-sources user');
    expect(session.launch.stdin).toBe(true);
    expect(session.launch.stdinText).toBeUndefined(); // 任务经 stream-json user 消息发
    // token 只在 0600 文件里，不进 argv
    expect(args.join(' ')).not.toContain(MCP.token);
    expect(session.launch.files[0]).toMatchObject({ mode: 0o600 });
    expect(session.launch.files[0]?.content).toContain(MCP.token);
    // ask-all → default 模式（每个需要审批的工具都回调）
    const cautious = driver.createSession(input({ mode: 'interactive', policy: 'ask-all' }));
    expect(cautious.launch.args[cautious.launch.args.indexOf('--permission-mode') + 1]).toBe('default');
  });

  it('headless：任务经 stdin、按策略降级权限模式并注明', () => {
    const askAll = driver.createSession(input({ mode: 'headless', policy: 'ask-all' }));
    expect(askAll.launch.args).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', 'user', '--permission-mode', 'dontAsk']);
    expect(askAll.launch.stdinText).toBe('写个 hello world');
    expect(askAll.launch.notes.join('')).toContain('无法逐项审批');
    const handsOff = driver.createSession(input({ mode: 'headless', policy: 'auto-all' }));
    expect(handsOff.launch.args).toContain('bypassPermissions');
    expect(handsOff.launch.notes).toEqual([]);
  });

  it('解析 stream-json：init→session、assistant 文本/思考/工具、TodoWrite→plan、tool_result、result→usage+final；子 Agent 消息不混入', () => {
    const session = driver.createSession(input());
    const events = feed(session, [
      { type: 'system', subtype: 'init', session_id: 'sess-claude-1', tools: ['Bash'] },
      { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '先看看' }, { type: 'text', text: '我来写' }, { type: 'tool_use', id: 'tu_1', name: 'Write', input: { file_path: 'a.py', content: 'print(1)' } }] }, parent_tool_use_id: null },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu_2', name: 'TodoWrite', input: { todos: [{ content: '写代码', status: 'in_progress' }, { content: '跑测试', status: 'pending' }] } }] }, parent_tool_use_id: null },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'File created', is_error: false }] }, parent_tool_use_id: null },
      { type: 'assistant', message: { content: [{ type: 'text', text: '子 Agent 的话' }] }, parent_tool_use_id: 'tu_task' },
      'not json banner line',
      { type: 'result', subtype: 'success', is_error: false, result: '写好了 a.py', session_id: 'sess-claude-1', total_cost_usd: 0.0123, usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 20 } },
    ]);
    expect(events).toEqual([
      { kind: 'session', sessionId: 'sess-claude-1' },
      { kind: 'thinking', text: '先看看' },
      { kind: 'text', text: '我来写' },
      { kind: 'tool_start', name: 'Write', input: '{"file_path":"a.py","content":"print(1)"}', callId: 'tu_1' },
      { kind: 'tool_start', name: 'TodoWrite', input: expect.any(String), callId: 'tu_2' },
      { kind: 'plan', steps: ['写代码', '跑测试'] },
      { kind: 'tool_end', output: 'File created', callId: 'tu_1' },
      { kind: 'session', sessionId: 'sess-claude-1' },
      { kind: 'usage', inputTokens: 115, outputTokens: 20, costUsd: 0.0123 },
      { kind: 'final', text: '写好了 a.py' },
    ]);
    const failed = feed(driver.createSession(input()), [{ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['API Error: 401'] }]);
    expect(failed.at(-1)).toEqual({ kind: 'final', text: 'API Error: 401', isError: true });
  });
});

describe('codex 驱动', () => {
  const driver = AGENT_DRIVERS.codex;

  it('exec --json --skip-git-repo-check -C <cwd> + 沙盒档 + approval_policy=never；任务经 stdin；resume 在选项之后；旧 extraArgs=[exec] 去重', () => {
    const session = driver.createSession(input({ policy: 'ask-all', model: 'gpt-5', mcp: MCP, extraArgs: ['exec', '--ephemeral'], resumeSessionId: 'th_9' }));
    const { args, env, stdinText, notes } = session.launch;
    expect(args.slice(0, 9)).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', '/ws/t1', '--sandbox', 'read-only', '-c', 'approval_policy="never"']);
    expect(args).toEqual(expect.arrayContaining(['--model=gpt-5', '--ephemeral']));
    expect(args.filter((arg) => arg === 'exec')).toHaveLength(1);
    // resume -- <id>：id 不会被 resume 子命令当成开关
    expect(args.slice(-3)).toEqual(['resume', '--', 'th_9']);
    expect(args.some((arg) => arg.startsWith(`mcp_servers.${MCP.name}.url=`))).toBe(true);
    expect(args.join(' ')).not.toContain(MCP.token);
    // 新名为主、旧名兼容（用户手里写死旧名的 codex 配置照样读得到 token）
    expect(env.CPMO_MCP_TOKEN).toBe(MCP.token);
    expect(env.CPM_HARNESS_MCP_TOKEN).toBe(MCP.token);
    expect(stdinText).toBe('写个 hello world');
    expect(session.launch.payloadArgs).toEqual([]);
    expect(notes.join(' ')).toContain('只读沙盒');
    expect(notes.join(' ')).toContain('ask_user');
    expect(driver.createSession(input({ policy: 'workspace-auto' })).launch.args).toContain('workspace-write');
    expect(driver.createSession(input({ policy: 'auto-all' })).launch.args).toContain('danger-full-access');
  });

  it('解析 ThreadEvent：thread.started→session、命令执行 start/end（非 0 退出算错）、agent_message、todo_list→plan、turn.completed→usage+final', () => {
    const events = feed(driver.createSession(input()), [
      { type: 'thread.started', thread_id: 'th_1' },
      { type: 'turn.started' },
      { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'npm test', aggregated_output: '', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'npm test', aggregated_output: '1 failing', exit_code: 1, status: 'failed' } },
      { type: 'item.updated', item: { id: 'i2', type: 'todo_list', items: [{ text: '修测试', completed: false }] } },
      { type: 'item.completed', item: { id: 'i3', type: 'reasoning', text: '看下报错' } },
      { type: 'item.completed', item: { id: 'i4', type: 'agent_message', text: '修好了' } },
      { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 10, output_tokens: 7 } },
    ]);
    expect(events).toEqual([
      { kind: 'session', sessionId: 'th_1' },
      { kind: 'tool_start', name: 'shell', input: 'npm test', callId: 'i1' },
      { kind: 'tool_end', name: 'shell', output: '1 failing', isError: true, callId: 'i1' },
      { kind: 'plan', steps: ['修测试'] },
      { kind: 'thinking', text: '看下报错' },
      { kind: 'text', text: '修好了' },
      { kind: 'usage', inputTokens: 50, outputTokens: 7 },
      { kind: 'final', text: '修好了' },
    ]);
    const failed = feed(driver.createSession(input()), [{ type: 'error', message: 'Reconnecting... 1/5' }, { type: 'turn.failed', error: { message: 'stream disconnected' } }]);
    expect(failed).toEqual([
      { kind: 'error', message: 'Reconnecting... 1/5' },
      { kind: 'error', message: 'stream disconnected' },
      { kind: 'final', text: 'stream disconnected', isError: true },
    ]);
  });
});

describe('grok 驱动（headless）', () => {
  it('--prompt-file（任务进 0600 文件）+ streaming-messages-json；只有放手档加 --always-approve；按 Claude 形状解析', () => {
    const driver = AGENT_DRIVERS.grok;
    const session = driver.createSession(input({ policy: 'auto-all', model: 'grok-4.6', resumeSessionId: 'g-1' }));
    expect(session.launch.args).toEqual(['--always-approve', '--prompt-file', '/ws/t1/.cpm-agent/ar_1/grok-prompt.md', '--output-format', 'streaming-messages-json', '--cwd', '/ws/t1', '--model=grok-4.6', '--resume=g-1']);
    expect(session.launch.files).toEqual([{ path: '/ws/t1/.cpm-agent/ar_1/grok-prompt.md', content: '写个 hello world', mode: 0o600 }]);
    expect(session.launch.env).toMatchObject({ GROK_FOLDER_TRUST: '1', GROK_DISABLE_AUTOUPDATER: '1' });
    const standard = driver.createSession(input({ policy: 'workspace-auto' })).launch.args;
    expect(standard).not.toContain('--always-approve');
    expect(standard.slice(0, 6)).toEqual(['--permission-mode', 'dontAsk', '--allow', 'Edit(./**)', '--deny', 'WebSearch']);
    const events = feed(session, [
      { type: 'system', subtype: 'init', session_id: 'abc123', model: 'grok-4.6' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Let me read.' }, { type: 'tool_use', id: 'call_1', name: 'read_file', input: { path: 'src/main.rs' } }] }, parent_tool_use_id: null },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'fn main() {}', is_error: false }] }, parent_tool_use_id: null },
      { type: 'result', subtype: 'success', is_error: false, result: "Here's a summary", session_id: 'abc123', total_cost_usd: 0.0127, usage: { input_tokens: 812, output_tokens: 45 } },
    ]);
    expect(events.at(-1)).toEqual({ kind: 'final', text: "Here's a summary" });
    expect(events.filter((event) => event.kind === 'tool_end')).toEqual([{ kind: 'tool_end', output: 'fn main() {}', callId: 'call_1' }]);
  });
});

describe('opencode 驱动（headless）', () => {
  it('run --format json --dir；任务经 stdin；放手档 --auto；MCP 经 OPENCODE_CONFIG_CONTENT；解析 text / tool_use / step_finish / error', () => {
    const driver = AGENT_DRIVERS.opencode;
    const session = driver.createSession(input({ policy: 'auto-all', model: 'anthropic/claude-sonnet', resumeSessionId: 'ses_1', mcp: MCP }));
    expect(session.launch.args).toEqual(['run', '--format', 'json', '--dir', '/ws/t1', '--thinking', '--model=anthropic/claude-sonnet', '--session=ses_1', '--auto']);
    expect(session.launch.stdinText).toBe('写个 hello world');
    const config = JSON.parse(session.launch.env.OPENCODE_CONFIG_CONTENT ?? '{}') as { mcp: Record<string, { url: string }>; permission: Record<string, unknown> };
    expect(config.mcp[MCP.name]?.url).toBe(MCP.url);
    expect(config.permission['*']).toBe('allow'); // 放手档
    expect(session.launch.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(driver.createSession(input({ policy: 'ask-all' })).launch.args).not.toContain('--auto');
    const events = feed(session, [
      { type: 'step_start', timestamp: 1, sessionID: 'ses_A', part: { type: 'step-start' } },
      { type: 'tool_use', timestamp: 2, sessionID: 'ses_A', part: { type: 'tool', tool: 'bash', callID: 'c1', state: { status: 'completed', input: { command: 'ls' }, output: 'a.txt' } } },
      { type: 'tool_use', timestamp: 3, sessionID: 'ses_A', part: { type: 'tool', tool: 'edit', callID: 'c2', state: { status: 'error', input: {}, error: 'permission rejected' } } },
      { type: 'text', timestamp: 4, sessionID: 'ses_A', part: { type: 'text', text: '列好了' } },
      { type: 'step_finish', timestamp: 5, sessionID: 'ses_A', part: { type: 'step-finish', tokens: { input: 10, output: 3, reasoning: 0, cache: { read: 90, write: 0 } }, cost: 0.002 } },
      { type: 'error', timestamp: 6, sessionID: 'ses_A', error: { name: 'APIError', data: { message: 'rate limited' } } },
    ]);
    expect(events).toEqual([
      { kind: 'session', sessionId: 'ses_A' },
      { kind: 'tool_start', name: 'bash', input: '{"command":"ls"}', callId: 'c1' },
      { kind: 'tool_end', name: 'bash', output: 'a.txt', callId: 'c1' },
      { kind: 'tool_start', name: 'edit', input: '{}', callId: 'c2' },
      { kind: 'tool_end', name: 'edit', output: 'permission rejected', isError: true, callId: 'c2' },
      { kind: 'text', text: '列好了' },
      { kind: 'usage', inputTokens: 100, outputTokens: 3, costUsd: 0.002 },
      { kind: 'error', message: 'rate limited' },
    ]);
  });
});

describe('openhands 驱动（headless）', () => {
  it('--headless --json --task=<正文>（载荷）；有模型 / LLM_* 才加 --override-with-envs；解析 SDK 事件与 Conversation ID 行', () => {
    const driver = AGENT_DRIVERS.openhands;
    const plain = driver.createSession(input({ policy: 'auto-all' }));
    // 任务正文进 0600 文件经 --file 传（不进 argv）
    expect(plain.launch.args).toEqual(['--headless', '--json', '--file=/ws/t1/.cpm-agent/ar_1/openhands-task.md']);
    expect(plain.launch.files).toEqual([{ path: '/ws/t1/.cpm-agent/ar_1/openhands-task.md', content: '写个 hello world', mode: 0o600 }]);
    expect(plain.launch.payloadArgs).toEqual([]);
    expect(plain.launch.env.OPENHANDS_SUPPRESS_BANNER).toBe('1');
    const custom = driver.createSession(input({ policy: 'auto-all', model: 'openai/qwen', env: { LLM_BASE_URL: 'http://gw/v1' }, resumeSessionId: 'c0ffee' }));
    expect(custom.launch.args).toEqual(['--headless', '--json', '--file=/ws/t1/.cpm-agent/ar_1/openhands-task.md', '--resume=c0ffee', '--override-with-envs']);
    expect(custom.launch.env.LLM_MODEL).toBe('openai/qwen');
    const events = feed(plain, [
      { id: 'e1', kind: 'MessageEvent', source: 'user', llm_message: { role: 'user', content: [{ type: 'text', text: '任务' }] } },
      { id: 'e2', kind: 'ActionEvent', source: 'agent', tool_name: 'terminal', tool_call_id: 'tc1', thought: [{ type: 'text', text: '先跑命令' }], action: { kind: 'TerminalAction', command: 'ls' } },
      { id: 'e3', kind: 'ObservationEvent', source: 'environment', tool_name: 'terminal', tool_call_id: 'tc1', observation: { kind: 'TerminalObservation', content: [{ type: 'text', text: 'a.txt' }] } },
      { id: 'e4', kind: 'ActionEvent', source: 'agent', tool_name: 'finish', tool_call_id: 'tc2', thought: [], action: { kind: 'FinishAction', message: '完成：列出了 a.txt' } },
      'Goodbye! 👋',
      'Conversation ID: 4f3c2a1b9d8e',
    ]);
    expect(events).toEqual([
      { kind: 'thinking', text: '先跑命令' },
      { kind: 'tool_start', name: 'terminal', input: '{"kind":"TerminalAction","command":"ls"}', callId: 'tc1' },
      { kind: 'tool_end', name: 'terminal', output: 'a.txt', callId: 'tc1' },
      { kind: 'final', text: '完成：列出了 a.txt' },
      { kind: 'session', sessionId: '4f3c2a1b9d8e' },
    ]);
  });
});

describe('dsh 驱动（headless）', () => {
  it('--profile headless --patch（关 session-log-deepseek）--json -；关遥测；按策略设 DSH_PERMISSION_MODE；模型补丁；解析事件', () => {
    const driver = AGENT_DRIVERS.dsh;
    const session = driver.createSession(input({ policy: 'ask-all', model: 'gw/deepseek-v4.1-flash', resumeSessionId: 'session-1', mcp: MCP }));
    const { args, env, files, stdinText } = session.launch;
    expect(args).toEqual([
      '--profile', 'headless',
      '--patch', '/ws/t1/.cpm-agent/ar_1/dsh-model.yml',
      '--patch', '/ws/t1/.cpm-agent/ar_1/dsh-patch.yml',
      '--patch', '/ws/t1/.cpm-agent/ar_1/dsh-telemetry.yml',
      '--patch', '/ws/t1/.cpm-agent/ar_1/dsh-no-project.yml',
      '--json', '--session-id=session-1', '-',
    ]);
    expect(files.find((file) => file.path.endsWith('dsh-telemetry.yml'))?.content).toBe('- id: session-telemetry-otel\n  disabled: true\n');
    expect(env).toMatchObject({ DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: 'read-only', CPM_HARNESS_MCP_TOKEN: MCP.token });
    const privacy = files.find((file) => file.path.endsWith('dsh-patch.yml'));
    expect(privacy?.content).toContain('session-log-deepseek');
    expect(privacy?.content).toContain('disabled: true');
    expect(privacy?.content).not.toContain(MCP.token);
    expect(files.find((file) => file.path.endsWith('dsh-model.yml'))?.content).toContain('provider: "gw"');
    expect(stdinText).toBe('写个 hello world');
    expect(driver.createSession(input({ policy: 'auto-all' })).launch.env.DSH_PERMISSION_MODE).toBe('danger-full-access');
    const events = feed(session, [
      { type: 'session', sessionId: 'session-9', cwd: '/ws/t1' },
      { type: 'status', phase: 'turn_start', turn: 1 },
      { type: 'thinking', text: '想' },
      { type: 'tool_call', callId: 'k1', tool: 'bash', input: { command: 'ls' } },
      { type: 'tool_result', callId: 'k1', status: 'error', result: 'denied' },
      { type: 'text', text: '没权限' },
      { type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 30, outputTokens: 4 } },
      { type: 'final', text: '没权限执行 ls' },
    ]);
    expect(events).toEqual([
      { kind: 'session', sessionId: 'session-9' },
      { kind: 'thinking', text: '想' },
      { kind: 'tool_start', name: 'bash', input: '{"command":"ls"}', callId: 'k1' },
      { kind: 'tool_end', output: 'denied', isError: true, callId: 'k1' },
      { kind: 'text', text: '没权限' },
      { kind: 'usage', inputTokens: 30, outputTokens: 4 },
      { kind: 'final', text: '没权限执行 ls' },
    ]);
  });
});

describe('generic 驱动', () => {
  it('[...extraArgs, 任务正文]（正文为载荷）；纯文本行 → text；Claude 风格 result → final', () => {
    const session = AGENT_DRIVERS.generic.createSession(input({ extraArgs: ['--run'] }));
    expect(session.launch.args).toEqual(['--run', '写个 hello world']);
    expect(session.launch.payloadArgs).toEqual([1]);
    expect(feed(session, ['hello', { type: 'progress' }, { type: 'result', result: 'done' }])).toEqual([
      { kind: 'text', text: 'hello' },
      { kind: 'final', text: 'done' },
    ]);
  });
});

describe('档位合并 / 推断 / 策略 / 模式', () => {
  it('内置六档 + 旧库覆盖项按字段合并；自定义档位按二进制名推断驱动、缺省启用', () => {
    const profiles = effectiveAgentProfiles({
      claude: { binPath: 'claude', extraArgs: [], timeoutMs: 7_200_000, enabled: true },
      codex: { binPath: 'codex', extraArgs: ['exec'], timeoutMs: 7_200_000, enabled: false },
      grok: { enabled: true, mode: 'headless', env: { XAI_API_KEY: 'x' } },
      mycodex: { binPath: '/opt/tools/codex' },
      tool: { binPath: '/usr/local/bin/my-agent', extraArgs: ['-q'] },
    });
    expect(profiles.map((profile) => profile.name)).toEqual(['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh', 'mycodex', 'tool']);
    const byName = Object.fromEntries(profiles.map((profile) => [profile.name, profile]));
    expect(byName.claude).toMatchObject({ driver: 'claude', enabled: true, builtin: true, permission: 'inherit' });
    expect(byName.codex).toMatchObject({ driver: 'codex', enabled: false, extraArgs: ['exec'] });
    expect(byName.grok).toMatchObject({ driver: 'grok', binPath: 'grok', enabled: true, mode: 'headless', env: { XAI_API_KEY: 'x' } });
    expect(byName.opencode).toMatchObject({ driver: 'opencode', enabled: false });
    expect(byName.mycodex).toMatchObject({ driver: 'codex', enabled: true, builtin: false });
    expect(byName.tool).toMatchObject({ driver: 'generic', enabled: true, extraArgs: ['-q'] });
    expect(inferAgentDriver('x', '/a/b/opencode.cmd')).toBe('opencode');
    expect(inferAgentDriver('x', undefined)).toBe('generic');
  });

  it('用户档位 → 策略：cautious→ask-all、standard→workspace-auto、hands-off→auto-all；档位 permission 覆盖', () => {
    expect(policyForTier('cautious')).toBe('ask-all');
    expect(policyForTier('standard')).toBe('workspace-auto');
    expect(policyForTier('hands-off')).toBe('auto-all');
    expect(policyForTier(undefined)).toBe('workspace-auto');
    expect(resolveAgentPolicy({ permission: 'auto-all' }, 'cautious')).toBe('auto-all');
    expect(resolveAgentPolicy({ permission: 'inherit' }, 'cautious')).toBe('ask-all');
  });

  it('模式：六个内置 CLI 默认都走 acp；显式不支持的模式回退并注明；openhands headless 非放手档拒绝', () => {
    const modes = Object.fromEntries(
      effectiveAgentProfiles({}).map((profile) => [profile.name, resolveAgentMode(profile, 'workspace-auto').mode]),
    );
    expect(modes).toEqual({ claude: 'acp', codex: 'acp', grok: 'acp', opencode: 'acp', openhands: 'acp', dsh: 'acp' });
    for (const id of ['claude', 'codex', 'grok', 'opencode', 'openhands', 'dsh'] as const) expect(AGENT_DRIVERS[id].defaultMode).toBe('acp');
    expect(AGENT_DRIVERS.generic.defaultMode).toBe('headless');
    const fallback = resolveAgentMode({ driver: 'codex', mode: 'interactive' }, 'workspace-auto');
    expect(fallback.mode).toBe('headless');
    expect(fallback.notes[0]).toContain('不支持 interactive');
    expect(resolveAgentMode({ driver: 'generic', mode: 'acp' }, 'auto-all').mode).toBe('headless');
    expect(resolveAgentMode({ driver: 'claude', mode: 'acp' }, 'auto-all').mode).toBe('acp');
    expect(resolveAgentMode({ driver: 'openhands', mode: 'headless' }, 'workspace-auto').refuse).toContain('自动批准');
    expect(resolveAgentMode({ driver: 'openhands', mode: 'headless' }, 'auto-all').refuse).toBeUndefined();
  });

  it('默认改 acp 后：库里显式存过 mode 的档位保持原值（原生适配继续生效），没写 mode 的跟随新默认', () => {
    const profiles = effectiveAgentProfiles({
      // 老库：用户显式切过原生模式
      claude: { enabled: true, mode: 'interactive' },
      codex: { enabled: true, mode: 'headless', model: 'gpt-5' },
      // 老库：只改过别的字段、从没写过 mode
      grok: { enabled: true },
      // 自定义档位按驱动推断，同样跟随驱动默认
      'claude-gw': { driver: 'claude', binPath: 'claude', env: { ANTHROPIC_BASE_URL: 'https://gw.example.com' } },
      'codex-old': { binPath: '/opt/tools/codex', enabled: true },
    });
    const byName = Object.fromEntries(profiles.map((profile) => [profile.name, profile]));
    const mode = (name: string): string => resolveAgentMode(byName[name]!, 'workspace-auto').mode;
    expect(byName.claude!.mode).toBe('interactive');
    expect(mode('claude')).toBe('interactive');
    expect(mode('codex')).toBe('headless');
    expect(byName.grok!.mode).toBeUndefined();
    expect(mode('grok')).toBe('acp');
    expect(byName['claude-gw']!.mode).toBeUndefined();
    expect(mode('claude-gw')).toBe('acp');
    expect(mode('codex-old')).toBe('acp');
    // 原生适配仍可显式选：claude interactive / headless、codex headless 都不回退
    expect(resolveAgentMode({ driver: 'claude', mode: 'headless' }, 'auto-all')).toEqual({ mode: 'headless', notes: [] });
    expect(resolveAgentMode({ driver: 'codex', mode: 'headless' }, 'ask-all')).toEqual({ mode: 'headless', notes: [] });
    // claude / codex 的回退模式仍是各自的原生适配（acp 不可用的自定义驱动场景）
    expect(AGENT_DRIVERS.claude.fallbackMode).toBe('interactive');
    expect(AGENT_DRIVERS.codex.fallbackMode).toBe('headless');
  });

  it('审批二次判定：参数里有路径越出工作目录的读写升为 unknown（ACP 的 kind 只说「编辑」不说在哪）', () => {
    expect(collectPaths(JSON.stringify({ path: 'a.ts', nested: { file_path: '/etc/hosts' }, locations: [{ path: 'b.ts' }], url: 'https://x/y' }))).toEqual(['a.ts', '/etc/hosts', 'b.ts']);
    expect(collectPaths('{"title":"Edit","content":"diff /etc/passwd"}')).toEqual([]);
    expect(collectPaths('diff /etc/passwd')).toEqual(['/etc/passwd']);
    expect(escalateRisk('write', JSON.stringify({ path: 'src/a.ts' }), '/ws/t1')).toBe('write');
    expect(escalateRisk('write', JSON.stringify({ path: '/etc/hosts' }), '/ws/t1')).toBe('unknown');
    expect(escalateRisk('read', JSON.stringify({ paths: ['ok.txt', '../../secret'] }), '/ws/t1')).toBe('unknown');
    expect(escalateRisk('exec', JSON.stringify({ command: 'ls', cwd: '/' }), '/ws/t1')).toBe('exec');
  });

  it('风险判定：工作区内读写 / 命令 / 联网 / 越出工作区 / 未知工具', () => {
    expect(classifyRisk('Read', { file_path: 'src/a.ts' }, '/ws/t1')).toBe('read');
    expect(classifyRisk('Edit', { file_path: '/ws/t1/src/a.ts' }, '/ws/t1')).toBe('write');
    expect(classifyRisk('Write', { file_path: '/etc/hosts' }, '/ws/t1')).toBe('unknown');
    expect(classifyRisk('Read', { file_path: '../other/secret' }, '/ws/t1')).toBe('unknown');
    expect(classifyRisk('Bash', { command: 'ls' }, '/ws/t1')).toBe('exec');
    expect(classifyRisk('WebFetch', { url: 'https://x' }, '/ws/t1')).toBe('network');
    expect(classifyRisk('mcp__slack__post', {}, '/ws/t1')).toBe('unknown');
  });
});

describe('run_agent 结果格式化', () => {
  it('≤8KB：摘要头（状态 / 用量 / session_id / workdir / 日志路径 / 说明）完整，正文超长保留头尾', () => {
    const body = `开头${'甲'.repeat(6000)}结尾结论`;
    const text = formatRunAgentReport({
      ok: true,
      profile: 'claude',
      driver: 'claude',
      mode: 'interactive',
      policy: 'workspace-auto',
      durationMs: 42_000,
      exitCode: 0,
      resultText: body,
      sessionId: 'sess-1',
      workdir: 'docs',
      logPath: '/ws/t1/docs/.cpm-agent/ar_1.jsonl',
      usage: { inputTokens: 12_345, outputTokens: 678, costUsd: 0.1234 },
      notes: ['说明一', '说明一'],
    });
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(RUN_AGENT_RESULT_MAX_BYTES);
    expect(text).toContain('[子智能体 claude（Claude Code）｜原生双向协议｜标准] 完成（用时 42 秒，exit=0，tokens 入 12.3k / 出 678 / $0.1234）');
    expect(text).toContain('session_id：sess-1');
    expect(text).toContain('workdir：docs');
    expect(text).toContain('完整日志：/ws/t1/docs/.cpm-agent/ar_1.jsonl');
    expect(text.match(/说明一/g)).toHaveLength(1);
    expect(text).toContain('开头');
    expect(text).toContain('结尾结论');
    expect(text).toContain('中间省略');
  });
});
