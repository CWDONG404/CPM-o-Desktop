/**
 * coding 前台的前台工具（coding-agent.delegateOnlyTools 关）：
 * - 每次前台工具调用（不含 delegate_task）下发 foreground.tool：开始 running，收尾 done / failed / aborted / recovered；原管理界面会话不下发；
 * - 模型写坏了 get_current_time 的格式（真机：`<function name="get_current_time"></param></function>`，服务端 XML 反序列化失败作废）：
 *   照样取时间，经 standalone 通知补给模型（不往作废的 id 回填），界面那一行标 recovered。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ForegroundToolMessage, InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as codingAgentPlugin from '../src/plugins/coding-agent';
import type { LlmClient } from '../src/plugins/brain';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const stubLlm: LlmClient = { chat: async () => ({ content: '好的。', toolCalls: [] }) };

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createHarness(options: { surface?: 'coding'; standalone?: boolean; locale?: string } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-fg-tools-')), 'workspaces') });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('coding-agent', 'delegateOnlyTools', false);
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://203.0.113.10:7029/e/demo/v1/realtime?mode=audio');
  for (const [key, value] of Object.entries({ dialect: 'semantic-v5', systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN, timeEnabled: true, standaloneEnabled: options.standalone ?? true })) {
    ctx.configCenter.set('o5-adapter', key, value);
  }
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: stubLlm });
  ctx.plugin(userPromptPlugin);
  ctx.plugin(agentRunnerPlugin);
  ctx.plugin(codingAgentPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({
    type: 'session.start',
    options: { muteOnConnect: false, ...(options.surface !== undefined ? { surface: options.surface } : {}), ...(options.locale !== undefined ? { locale: options.locale } : {}) },
  });
  await tick();
  await tick();
  ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'stub-sess-1' });
  await tick();
  const wire = async (frame: Record<string, unknown>): Promise<void> => {
    ctx.o5.ws.dispatch(frame);
    await tick();
    await tick();
  };
  const tools = (): ForegroundToolMessage[] => messages.filter((message): message is ForegroundToolMessage => message.type === 'foreground.tool');
  const standalones = (): string[] => outbound.flatMap((event) => (event.type === 'input.standalone' ? [event.text] : []));
  const results = (): O5ClientEvent[] => outbound.filter((event) => event.type === 'input.tool_result' || event.type === 'input.tool_result.delta');
  return { ctx, wire, tools, standalones, results };
}

/** 真机那一串：参数流写坏（多一个 </param>），服务端 done 错误帧作废。 */
async function malformedTimeCall(h: Awaited<ReturnType<typeof createHarness>>, id: string): Promise<void> {
  await h.wire({ type: 'response.tool_call.delta', tool_call_id: id, steps: [{ kind: 'text', text: '<function name="get_current_time"></param></function>' }] });
  await h.wire({ type: 'response.tool_call.done', tool_call_id: id, error: 'O5ToolDeserializeError: tool call 不是合法 XML：mismatched tag: line 1, column 36' });
}

describe('coding 前台的前台工具：界面显示 + 写坏格式的补救', () => {
  it('正常调用：running → done（带参数和结果摘要）；delegate_task 不出这一行', async () => {
    const h = await createHarness({ surface: 'coding' });
    await h.wire({ type: 'response.tool_call.done', tool_call_id: 'tc_000001', call: { name: 'get_current_time', arguments: {} } });
    expect(h.tools().map((tool) => [tool.name, tool.status])).toEqual([
      ['get_current_time', 'running'],
      ['get_current_time', 'done'],
    ]);
    expect(h.tools()[1]!.result).toContain('timezone');
    expect(h.tools()[0]!.args).toBeUndefined(); // {} 不显示
  });

  it('get_current_time 格式写坏：经 standalone 补报当前时间，不往作废的 id 回填，界面标 recovered', async () => {
    const h = await createHarness({ surface: 'coding' });
    await malformedTimeCall(h, 'tc_000004');
    expect(h.results()).toEqual([]);
    const notice = h.standalones().find((text) => text.includes('现在是'));
    expect(notice).toBeDefined();
    expect(notice).toContain('刚才查时间的调用没成功');
    expect(h.tools()).toEqual([expect.objectContaining({ toolCallId: expect.any(String), name: 'get_current_time', status: 'recovered', reason: expect.stringContaining('O5ToolDeserializeError') })]);
  });

  it('英文会话补报英文；文本通道关着：不补报，界面标 aborted', async () => {
    const en = await createHarness({ surface: 'coding', locale: 'en-US' });
    await malformedTimeCall(en, 'tc_000001');
    expect(en.standalones().some((text) => text.startsWith('It is now'))).toBe(true);
    const off = await createHarness({ surface: 'coding', standalone: false });
    await malformedTimeCall(off, 'tc_000001');
    expect(off.standalones()).toEqual([]);
    expect(off.tools().map((tool) => tool.status)).toEqual(['aborted']);
  });

  it('原管理界面会话：不下发 foreground.tool，也不做补救（行为不变）', async () => {
    const h = await createHarness();
    await h.wire({ type: 'response.tool_call.done', tool_call_id: 'tc_000001', call: { name: 'get_current_time', arguments: {} } });
    await malformedTimeCall(h, 'tc_000002');
    expect(h.tools()).toEqual([]);
    expect(h.standalones().some((text) => text.includes('现在是'))).toBe(false);
  });
});
