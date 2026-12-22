/**
 * agent-runner 桥接层单测（无子进程）：NDJSON JSON-RPC 连接（超时 / 取消 / 分包 / 超长行 / 批量 / 关闭）、
 * 审批与表单映射（风险档、选项挑选、MCP 桥内置工具识别、表单字段与回填）、session/update 归一化边界。
 */
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AcpClient } from '../src/plugins/agent-runner/bridge/acp-client';
import { createTurnState, normalizeSessionUpdate } from '../src/plugins/agent-runner/bridge/acp-events';
import type { AgentEvent } from '../src/plugins/agent-runner/types';
import {
  answerToElicitationValue,
  elicitationFields,
  isBridgeToolCall,
  riskOfToolKind,
  selectPermissionOutcome,
  toPermissionAsk,
} from '../src/plugins/agent-runner/bridge/acp-requests';
import {
  JsonRpcAbortedError,
  JsonRpcClosedError,
  JsonRpcError,
  JsonRpcTimeoutError,
  NdjsonRpcConnection,
  type NdjsonRpcOptions,
} from '../src/plugins/agent-runner/bridge/jsonrpc-ndjson';

function pair(opts: Partial<NdjsonRpcOptions> = {}) {
  const fromPeer = new PassThrough();
  const toPeer = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  let pendingText = '';
  toPeer.on('data', (chunk: Buffer) => {
    pendingText += chunk.toString('utf8');
    let nl;
    while ((nl = pendingText.indexOf('\n')) !== -1) {
      sent.push(JSON.parse(pendingText.slice(0, nl)));
      pendingText = pendingText.slice(nl + 1);
    }
  });
  const protocolErrors: string[] = [];
  const notifications: Array<{ method: string; params: unknown }> = [];
  const conn = new NdjsonRpcConnection(fromPeer, toPeer, {
    onRequest: async () => null,
    onNotification: (method, params) => notifications.push({ method, params }),
    onProtocolError: (d) => protocolErrors.push(d),
    cancelNotification: '$/cancel_request',
    ...opts,
  });
  const peerSend = (msg: unknown): void => {
    fromPeer.write(`${JSON.stringify(msg)}\n`);
  };
  return { conn, fromPeer, sent, peerSend, protocolErrors, notifications };
}

const tick = () => new Promise((r) => setTimeout(r, 5));

describe('NdjsonRpcConnection', () => {
  it('请求 / 响应 / 错误响应；迟到响应被丢弃', async () => {
    const { conn, sent, peerSend } = pair();
    const ok = conn.request('ping', { a: 1 });
    const bad = conn.request('boom', {});
    await tick();
    expect(sent.map((m) => [m.id, m.method])).toEqual([
      [1, 'ping'],
      [2, 'boom'],
    ]);
    peerSend({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'bad params', data: { x: 1 } } });
    peerSend({ jsonrpc: '2.0', id: 1, result: { pong: true } });
    await expect(ok).resolves.toEqual({ pong: true });
    const err = await bad.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JsonRpcError);
    expect((err as JsonRpcError).code).toBe(-32602);
    expect((err as JsonRpcError).data).toEqual({ x: 1 });
    peerSend({ jsonrpc: '2.0', id: 1, result: 'again' }); // 无主响应：静默
  });

  it('超时 / 取消：拒绝并通知对端 $/cancel_request', async () => {
    const { conn, sent } = pair();
    await expect(conn.request('slow', {}, { timeoutMs: 20 })).rejects.toBeInstanceOf(JsonRpcTimeoutError);
    const controller = new AbortController();
    const aborted = conn.request('slow2', {}, { signal: controller.signal });
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(JsonRpcAbortedError);
    await tick();
    expect(sent.filter((m) => m.method === '$/cancel_request').map((m) => m.params)).toEqual([{ requestId: 1 }, { requestId: 2 }]);
  });

  it('对端请求：结果 / JsonRpcError / 普通异常各回对应响应；$/cancel_request abort 处理器', async () => {
    let seenSignal: AbortSignal | undefined;
    const { sent, peerSend } = pair({
      onRequest: async (method, _params, ctx) => {
        if (method === 'ok') return { fine: 1 };
        if (method === 'typed') throw new JsonRpcError(-32601, 'nope');
        if (method === 'wait') {
          seenSignal = ctx.signal;
          await new Promise((r) => ctx.signal.addEventListener('abort', r));
          throw new Error('aborted');
        }
        throw new Error('kaboom');
      },
    });
    peerSend({ jsonrpc: '2.0', id: 'a', method: 'ok' });
    peerSend({ jsonrpc: '2.0', id: 'b', method: 'typed' });
    peerSend({ jsonrpc: '2.0', id: 'c', method: 'other' });
    peerSend({ jsonrpc: '2.0', id: 'd', method: 'wait' });
    await tick();
    peerSend({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId: 'd' } });
    await tick();
    expect(seenSignal?.aborted).toBe(true);
    const byId = Object.fromEntries(sent.map((m) => [m.id, m]));
    expect(byId.a?.result).toEqual({ fine: 1 });
    expect(byId.b?.error).toEqual({ code: -32601, message: 'nope' });
    expect(byId.c?.error).toEqual({ code: -32603, message: 'kaboom' });
    expect((byId.d?.error as { code: number }).code).toBe(-32603);
  });

  it('跨 chunk 分包（含切开的 UTF-8 多字节）、批量消息、非 JSON 行、超长行丢弃后继续', async () => {
    const { fromPeer, notifications, protocolErrors } = pair({ maxLineChars: 80 });
    const line = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'n', params: { t: '中文' } })}\n`);
    const cut = line.indexOf(Buffer.from('文')) + 1; // 切在多字节字符中间
    fromPeer.write(line.subarray(0, cut));
    fromPeer.write(line.subarray(cut));
    fromPeer.write(`${JSON.stringify([{ jsonrpc: '2.0', method: 'b1' }, { jsonrpc: '2.0', method: 'b2' }])}\n`);
    fromPeer.write('not json\n');
    fromPeer.write(`${'x'.repeat(100)}`);
    fromPeer.write(`${'y'.repeat(10)}\n`);
    fromPeer.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'after' })}\n`);
    await tick();
    expect(notifications.map((n) => n.method)).toEqual(['n', 'b1', 'b2', 'after']);
    expect(notifications[0]?.params).toEqual({ t: '中文' });
    expect(protocolErrors.some((e) => e.includes('非 JSON'))).toBe(true);
    expect(protocolErrors.some((e) => e.includes('超过 80'))).toBe(true);
  });

  it('输入结束：末行无换行也照收；挂起请求以 JsonRpcClosedError 拒绝；之后请求立即失败', async () => {
    const { conn, fromPeer, notifications } = pair();
    const pending = conn.request('never', {});
    fromPeer.end(JSON.stringify({ jsonrpc: '2.0', method: 'last' }));
    await expect(pending).rejects.toBeInstanceOf(JsonRpcClosedError);
    expect(notifications.map((n) => n.method)).toEqual(['last']);
    expect(conn.closed).toBe(true);
    await expect(conn.request('x', {})).rejects.toBeInstanceOf(JsonRpcClosedError);
  });
});

describe('审批映射', () => {
  it('ToolKind → 风险档（拿不准一律 unknown）', () => {
    expect(['read', 'search', 'think', 'edit', 'delete', 'move', 'execute', 'fetch', 'switch_mode', undefined].map(riskOfToolKind)).toEqual([
      'read', 'read', 'read', 'write', 'write', 'write', 'exec', 'network', 'unknown', 'unknown',
    ]);
  });

  it('无 rawInput 时授权卡参数取 title + 内容摘要；工具名 name > title > kind', () => {
    const ask = toPermissionAsk({
      sessionId: 's',
      toolCall: { title: 'Apply 3 actions', kind: 'other', content: [{ type: 'content', content: { type: 'text', text: 'rm a; mv b c' } }, { type: 'diff', path: 'x.ts' }] },
      options: [],
    });
    expect(ask).toEqual({ tool: 'Apply 3 actions', input: '{"title":"Apply 3 actions","content":"rm a; mv b c\\ndiff x.ts"}', risk: 'unknown', targets: { paths: ['x.ts'], complete: true } });
    expect(toPermissionAsk({ sessionId: 's', toolCall: { name: 'Bash', title: 'Run x', rawInput: 'x' }, options: [] }).tool).toBe('Bash');
  });

  it('非标准 kind：按名字兜底且优先一次性选项；拒绝找不到时 cancelled', () => {
    const odd = [
      { optionId: 'a2', name: 'Allow always', kind: 'x' },
      { optionId: 'a1', name: 'Allow', kind: 'x' },
      { optionId: 'd', name: 'Deny', kind: 'x' },
    ];
    expect(selectPermissionOutcome(odd, 'allow')).toEqual({ outcome: { outcome: 'selected', optionId: 'a1' } });
    expect(selectPermissionOutcome(odd, 'deny')).toEqual({ outcome: { outcome: 'selected', optionId: 'd' } });
    expect(selectPermissionOutcome([{ optionId: 'a', name: 'Allow', kind: 'allow_once' }], 'deny')).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(selectPermissionOutcome(odd, 'cancelled')).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('识别 MCP 桥内置工具（各家命名），不误伤同名前缀 / 其它 server / 额外工具', () => {
    const yes = ['mcp__cpm_harness__ask_user', 'cpm_harness__report_progress', 'cpm_harness_ask_user', 'cpm_harness: ask_user', 'Tool cpm_harness/ask_user'];
    const no = ['ask_user', 'mcp__other__ask_user', 'mcp__cpm_harness__todo_add', 'mcp__cpm_harness__ask_user_extra', 'xcpm_harness__ask_user'];
    for (const name of yes) expect(isBridgeToolCall({ name }, 'cpm_harness'), name).toBe(true);
    for (const name of no) expect(isBridgeToolCall({ name, title: name }, 'cpm_harness'), name).toBe(false);
    expect(isBridgeToolCall({ title: 'mcp__cpm_harness__ask_user' }, 'cpm_harness')).toBe(true);
    expect(isBridgeToolCall(undefined, 'cpm_harness')).toBe(false);
  });
});

describe('表单提问映射', () => {
  it('url 模式不支持；无属性 → 确认型问题（确认 accept / 拒绝 decline）', () => {
    expect(elicitationFields({ mode: 'url', message: 'open' })).toBeUndefined();
    const [confirm] = elicitationFields({ message: '继续部署？' }) ?? [];
    expect(confirm?.question).toEqual({ question: '继续部署？', options: ['确认 / Confirm', '否 / No'] });
    expect(confirm && answerToElicitationValue(confirm, { values: ['确认 / Confirm'], freeText: '', deferred: false })).toBe(true);
    expect(confirm && answerToElicitationValue(confirm, { values: ['否 / No'], freeText: '', deferred: false })).toBe(false);
  });

  it('布尔 / 多选 / 数字 / 枚举 的问题与回填', () => {
    const fields =
      elicitationFields({
        message: '配置',
        requestedSchema: {
          properties: {
            ok: { type: 'boolean', title: '同意' },
            tags: { type: 'array', items: { anyOf: [{ const: 'a', title: 'Alpha' }, { const: 'b', title: 'Beta' }] } },
            n: { type: 'number' },
            env: { type: 'string', enum: ['dev', 'prod'] },
          },
          required: ['ok'],
        },
      }) ?? [];
    const [ok, tags, n, env] = fields;
    expect(ok?.question.options).toEqual(['是 / Yes', '否 / No']);
    expect(ok?.required).toBe(true);
    expect(tags?.question).toMatchObject({ options: ['Alpha', 'Beta'], multiple: true });
    expect(env?.question.options).toEqual(['dev', 'prod']);
    const a = (values: string[], freeText = '') => ({ values, freeText, deferred: false });
    expect(ok && answerToElicitationValue(ok, a([], '好的'))).toBe(true);
    expect(ok && answerToElicitationValue(ok, a([], '随便'))).toBeUndefined();
    expect(tags && answerToElicitationValue(tags, a(['Beta', 'Alpha']))).toEqual(['b', 'a']);
    expect(tags && answerToElicitationValue(tags, a([], 'Alpha，b'))).toEqual(['a', 'b']);
    expect(n && answerToElicitationValue(n, a([], '3.5'))).toBe(3.5);
    expect(n && answerToElicitationValue(n, a([], 'abc'))).toBeUndefined();
    expect(env && answerToElicitationValue(env, a(['prod']))).toBe('prod');
    expect(env && answerToElicitationValue(env, { values: [], freeText: 'x', deferred: true })).toBeUndefined();
  });
});

describe('session/update 归一化边界', () => {
  it('只有 update 没有 tool_call 也成对产出；重复终态只出一次 tool_end；无 rawOutput 取文本内容', () => {
    const state = createTurnState();
    const first = normalizeSessionUpdate(
      { sessionUpdate: 'tool_call_update', toolCallId: 'x', title: 'Fetch url', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok body' } }] },
      state,
    );
    expect(first).toEqual([
      { kind: 'tool_start', callId: 'x', name: 'Fetch url' },
      { kind: 'tool_end', callId: 'x', name: 'Fetch url', output: 'ok body' },
    ]);
    expect(normalizeSessionUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'x', status: 'completed' }, state)).toEqual([]);
  });

  it('长参数截断；非美元成本、用户消息回放、未知变体不产出事件', () => {
    const state = createTurnState();
    const [start] = normalizeSessionUpdate({ sessionUpdate: 'tool_call', toolCallId: 'y', title: 'Write', rawInput: { body: 'z'.repeat(5000) } }, state);
    expect(start?.kind === 'tool_start' && start.input?.length).toBe(2001);
    expect(normalizeSessionUpdate({ sessionUpdate: 'usage_update', used: 1, size: 2, cost: { amount: 1, currency: 'CNY' } }, state)).toEqual([]);
    expect(normalizeSessionUpdate({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'q' } }, state)).toEqual([]);
    expect(normalizeSessionUpdate({ sessionUpdate: 'something_new' }, state)).toEqual([]);
    expect(state.text).toEqual([]);
  });
});

describe('AcpClient（进程内对端）', () => {
  it('工具状态跨轮保留：轮末迟到的 tool_call_update 不重复产出 tool_start；文本按轮清空', async () => {
    const toAgent = new PassThrough();
    const fromAgent = new PassThrough();
    const events: AgentEvent[] = [];
    const client = new AcpClient(fromAgent, toAgent, {
      run: { runId: 'r', taskId: 't', profile: 'p', policy: 'ask-all' },
      handlers: { ask: async () => ({ values: [], freeText: '', deferred: true }), authorize: async () => 'deny', progress: () => undefined },
      onEvent: (e) => events.push(e),
    });
    const send = (m: unknown) => fromAgent.write(`${JSON.stringify(m)}\n`);
    const upd = (update: Record<string, unknown>) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update } });
    let buf = '';
    toAgent.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const msg = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (msg.method === 'session/prompt') {
          const turn = msg.params.prompt[0].text as string;
          if (turn === 'one') upd({ sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Build', status: 'in_progress' });
          upd({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-${turn}` } });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          if (turn === 'one') upd({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: 'done' });
        }
      }
    });
    expect((await client.prompt('s', 'one')).text).toBe('reply-one');
    await tick();
    expect((await client.prompt('s', 'two')).text).toBe('reply-two');
    expect(events.filter((e) => e.kind === 'tool_start')).toHaveLength(1);
    expect(events.filter((e) => e.kind === 'tool_end')).toEqual([{ kind: 'tool_end', callId: 'c1', name: 'Build', output: 'done' }]);
    client.close();
  });
});
