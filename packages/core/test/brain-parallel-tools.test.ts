/**
 * 同轮并行工具调用（brain.parallelToolCalls）：
 * - 一次回复里多个可并行调用并发执行（时间戳证明重叠），tool 消息按原调用顺序写回历史；
 * - 并发上限 maxParallelTools；不可并行的调用把批次切开（先后关系不乱）；开关关闭完全回到串行；
 * - 授权在开跑前逐个问（同一时刻只一张卡），部分拒绝只影响被拒的那个；单个失败不影响其他；
 * - 批次中途停止：全部工具经取消闸与执行器一起中止，之后不写任何副作用；
 * - 进度：批次开头「并行执行 N 个工具：…」，每个工具完成时实时一条「已完成 k」；
 * - OpenAI 兼容请求体：开关开且带工具时 parallel_tool_calls=true，端点拒收该字段时去掉重发。
 * 全部桩 LLM / 桩工具，不连任何模型。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import { OpenAiLlmClient, type LlmChatResponse, type LlmClient, type LlmMessage, type LlmToolCall } from '../src/plugins/brain';
import type { BrainTool } from '../src/plugins/brain/tools';
import { planToolSegments } from '../src/plugins/brain/tool-batches';

const contexts: Context[] = [];
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const ctx of contexts.splice(0)) {
    for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
    await ctx.stop();
  }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(5);
  }
}

interface ProbeRun {
  name: string;
  start: number;
  end?: number;
  aborted?: boolean;
}

/** 桩工具：记开始/结束时刻；delayMs 模拟耗时，hang=只在取消信号到来时结束，fail=执行中抛错。 */
function probe(name: string, log: ProbeRun[], behavior: { delayMs?: number; hang?: boolean; fail?: boolean } = {}): BrainTool {
  return {
    definition: { type: 'function', function: { name, description: `测试桩 ${name}`, parameters: { type: 'object', properties: {} } } },
    async execute(_args, context) {
      const run: ProbeRun = { name, start: Date.now() };
      log.push(run);
      if (behavior.hang === true) {
        await new Promise<void>((_resolve, reject) => {
          context.signal?.addEventListener('abort', () => {
            run.aborted = true;
            reject(new Error('aborted'));
          }, { once: true });
        });
      }
      if (behavior.delayMs !== undefined) await wait(behavior.delayMs);
      run.end = Date.now();
      if (behavior.fail === true) throw new Error(`${name} 爆了`);
      return { spoken: `${name} 的结果` };
    },
  };
}

const call = (id: string, name: string, args: Record<string, unknown> = {}): LlmToolCall => ({ id, name, arguments: JSON.stringify(args) });

/** 首轮发出给定的工具调用，之后每轮直接出结论；记录每次请求（第二次请求里看写回的 tool 消息）。 */
function scriptedLlm(first: LlmToolCall[], preamble = '我同时查一下'): { llm: LlmClient; requests: LlmMessage[][] } {
  const requests: LlmMessage[][] = [];
  const llm: LlmClient = {
    async chat(messages) {
      requests.push(messages.map((message) => ({ ...message })));
      if (requests.length === 1) return { content: preamble, toolCalls: first } satisfies LlmChatResponse;
      return { content: '都查好了。', toolCalls: [] };
    },
  };
  return { llm, requests };
}

async function createCtx(
  llm: LlmClient,
  tools: BrainTool[],
  config: Record<string, unknown> = {},
  options: { userPrompt?: boolean; executor?: boolean } = {},
): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  if (options.executor === true) {
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-parallel-'));
    roots.push(workspacesRoot);
    ctx.plugin(ExecutorService, { workspacesRoot });
  }
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  const names = tools.map((tool) => tool.definition.function.name);
  ctx.configCenter.set('brain', 'parallelSafeTools', [...names, 'web_search']);
  for (const [key, value] of Object.entries(config)) ctx.configCenter.set('brain', key, value);
  ctx.plugin(brainPlugin, { llm });
  if (options.userPrompt === true) ctx.plugin(userPromptPlugin);
  await wait(0);
  for (const tool of tools) ctx.brain.toolExecutor.register(tool, 'builtin');
  contexts.push(ctx);
  return ctx;
}

const toolMessages = (messages: LlmMessage[]): LlmMessage[] => messages.filter((message) => message.role === 'tool');
const settledOf = (ctx: Context, id: string): boolean => {
  const status = ctx.brain.observe(id)?.status;
  return status === 'done' || status === 'failed' || status === 'cancelled';
};

describe('同轮并行工具调用', () => {
  it('多个可并行调用并发执行（时间重叠），tool 消息按原调用顺序写回', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 150 }), probe('probe_b', log, { delayMs: 80 }), probe('probe_c', log, { delayMs: 20 })];
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b'), call('c3', 'probe_c')]);
    const ctx = await createCtx(llm, tools);
    const task = ctx.brain.delegate('同时查三件事', 'default', 'sess_par');
    await waitFor(() => settledOf(ctx, task.id));
    expect(ctx.brain.observe(task.id)?.status).toBe('done');

    const byName = new Map(log.map((run) => [run.name, run]));
    const a = byName.get('probe_a')!;
    const b = byName.get('probe_b')!;
    const c = byName.get('probe_c')!;
    // 重叠：b、c 都在 a 结束之前开始；完成顺序 c → b → a 与调用顺序相反
    expect(b.start).toBeLessThan(a.end!);
    expect(c.start).toBeLessThan(a.end!);
    expect(c.end!).toBeLessThan(a.end!);
    // 写回：第二次推理请求里 tool 消息仍按 c1, c2, c3 的原调用顺序
    const written = toolMessages(requests[1]!);
    expect(written.map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
    expect(written.map((message) => message.content)).toEqual(['probe_a 的结果', 'probe_b 的结果', 'probe_c 的结果']);
    // 中间消息：tool_result 按完成顺序实时发（c 最先）
    const results = (ctx.brain.messages(task.id) ?? []).filter((message) => message.kind === 'tool_result');
    expect(results.map((message) => message.content.split(']')[0])).toEqual(['[probe_c', '[probe_b', '[probe_a']);
  });

  it('进度：批次开头一条「并行执行 N 个工具：…」，每个工具完成时实时一条「已完成 k」', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 60 }), probe('probe_b', log, { delayMs: 10 })];
    const { llm } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b')]);
    const ctx = await createCtx(llm, tools);
    const task = ctx.brain.delegate('并行进度', 'default', 'sess_progress');
    await waitFor(() => settledOf(ctx, task.id));
    const progress = (ctx.brain.messages(task.id) ?? []).filter((message) => message.kind === 'progress' && message.progress?.parallel !== undefined);
    expect(progress[0]!.content).toContain('并行执行 2 个工具：probe_a、probe_b');
    expect(progress[0]!.progress?.parallel).toEqual({ total: 2, done: 0, tools: ['probe_a', 'probe_b'] });
    expect(progress[1]!.progress?.parallel).toEqual({ total: 2, done: 1, tools: ['probe_a'] });
    expect(progress[1]!.content).toContain('已完成 1');
    expect(progress[2]!.progress?.parallel).toEqual({ total: 2, done: 2, tools: [] });
    // 批次形态不再逐调用各报一条「正在执行 X」
    const perCall = (ctx.brain.messages(task.id) ?? []).filter(
      (message) => message.kind === 'progress' && message.progress?.phase === 'tool' && message.progress.parallel === undefined,
    );
    expect(perCall).toHaveLength(0);
  });

  it('并发上限 maxParallelTools：3 个调用上限 2 时最多同时 2 个在跑，第 3 个等前面的做完再开跑', async () => {
    const log: ProbeRun[] = [];
    let running = 0;
    let peak = 0;
    const counting = (name: string): BrainTool => {
      const inner = probe(name, log, { delayMs: 60 });
      return {
        ...inner,
        async execute(args, context) {
          running += 1;
          peak = Math.max(peak, running);
          try {
            return await inner.execute(args, context);
          } finally {
            running -= 1;
          }
        },
      };
    };
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b'), call('c3', 'probe_c')]);
    const ctx = await createCtx(llm, [counting('probe_a'), counting('probe_b'), counting('probe_c')], { maxParallelTools: 2 });
    const task = ctx.brain.delegate('限流', 'default', 'sess_limit');
    await waitFor(() => settledOf(ctx, task.id));
    expect(peak).toBe(2);
    const third = log.find((run) => run.name === 'probe_c')!;
    expect(third.start).toBeGreaterThanOrEqual(Math.min(...log.filter((run) => run.name !== 'probe_c').map((run) => run.end!)));
    expect(toolMessages(requests[1]!).map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('不可并行的调用把批次切开：清单外工具前后的调用不跨过它执行', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 40 }), probe('probe_b', log, { delayMs: 40 })];
    const serial = probe('probe_serial', log, { delayMs: 40 });
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_serial'), call('c3', 'probe_b')]);
    const ctx = await createCtx(llm, tools);
    ctx.brain.toolExecutor.register(serial, 'builtin'); // 不在 parallelSafeTools 里
    const task = ctx.brain.delegate('先后有依赖', 'default', 'sess_seg');
    await waitFor(() => settledOf(ctx, task.id));
    const byName = new Map(log.map((run) => [run.name, run]));
    expect(byName.get('probe_serial')!.start).toBeGreaterThanOrEqual(byName.get('probe_a')!.end!);
    expect(byName.get('probe_b')!.start).toBeGreaterThanOrEqual(byName.get('probe_serial')!.end!);
    expect(toolMessages(requests[1]!).map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
  });

  it('总开关关闭（parallelToolCalls=false）：完全回到逐个串行（无重叠、逐调用各报进度）', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 40 }), probe('probe_b', log, { delayMs: 10 })];
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b')]);
    const ctx = await createCtx(llm, tools, { parallelToolCalls: false });
    const task = ctx.brain.delegate('串行', 'default', 'sess_serial');
    await waitFor(() => settledOf(ctx, task.id));
    const byName = new Map(log.map((run) => [run.name, run]));
    expect(byName.get('probe_b')!.start).toBeGreaterThanOrEqual(byName.get('probe_a')!.end!);
    const progress = (ctx.brain.messages(task.id) ?? []).filter((message) => message.kind === 'progress' && message.progress?.phase === 'tool');
    expect(progress.map((message) => message.progress?.tool)).toEqual(['probe_a', 'probe_b']);
    expect(progress.every((message) => message.progress?.parallel === undefined)).toBe(true);
    expect(toolMessages(requests[1]!).map((message) => message.tool_call_id)).toEqual(['c1', 'c2']);
  });

  it('单个失败不影响其他：抛错的工具折叠成失败结果，其余照常写回', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 30 }), probe('probe_bad', log, { fail: true }), probe('probe_c', log, { delayMs: 10 })];
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_bad'), call('c3', 'probe_c')]);
    const ctx = await createCtx(llm, tools);
    const task = ctx.brain.delegate('有一个会失败', 'default', 'sess_fail');
    await waitFor(() => settledOf(ctx, task.id));
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    const written = toolMessages(requests[1]!);
    expect(written.map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
    expect(written[0]!.content).toBe('probe_a 的结果');
    expect(written[1]!.content).toContain('[工具失败] probe_bad');
    expect(written[2]!.content).toBe('probe_c 的结果');
  });

  it('授权串行：开跑前逐个弹卡（同一时刻只一张），被拒绝的产出「用户拒绝」结果，其余照跑', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { delayMs: 30 }), probe('probe_b', log, { delayMs: 30 }), probe('probe_c', log, { delayMs: 30 })];
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b'), call('c3', 'probe_c')]);
    const ctx = await createCtx(llm, tools, {}, { userPrompt: true });
    ctx.configCenter.set('permission', 'tier', 'cautious'); // 每个工具都先问
    const task = ctx.brain.delegate('都要授权', 'default', 'sess_auth');

    await waitFor(() => ctx.userPrompt.list('sess_auth').length === 1);
    const first = ctx.userPrompt.list('sess_auth');
    expect(first).toHaveLength(1);
    expect(first[0]!.kind === 'authorize' ? first[0]!.toolName : '').toBe('probe_a');
    expect(ctx.brain.latestProgress(task.id)?.phase).toBe('awaiting_auth');
    ctx.userPrompt.respond(first[0]!.id, { decision: 'once' });

    await waitFor(() => ctx.userPrompt.list('sess_auth')[0]?.id !== undefined && ctx.userPrompt.list('sess_auth')[0]!.id !== first[0]!.id);
    const second = ctx.userPrompt.list('sess_auth');
    expect(second).toHaveLength(1);
    expect(second[0]!.kind === 'authorize' ? second[0]!.toolName : '').toBe('probe_b');
    ctx.userPrompt.respond(second[0]!.id, { decision: 'deny' });

    await waitFor(() => ctx.userPrompt.list('sess_auth')[0] !== undefined && ctx.userPrompt.list('sess_auth')[0]!.id !== second[0]!.id);
    const third = ctx.userPrompt.list('sess_auth');
    expect(third[0]!.kind === 'authorize' ? third[0]!.toolName : '').toBe('probe_c');
    expect(log).toHaveLength(0); // 授权全部问完之前一个都不开跑
    ctx.userPrompt.respond(third[0]!.id, { decision: 'once' });

    await waitFor(() => settledOf(ctx, task.id));
    expect(log.map((run) => run.name).sort()).toEqual(['probe_a', 'probe_c']);
    const runA = log.find((run) => run.name === 'probe_a')!;
    const runC = log.find((run) => run.name === 'probe_c')!;
    expect(runC.start).toBeLessThan(runA.end!); // 授权完的两个并发
    const written = toolMessages(requests[1]!);
    expect(written.map((message) => message.tool_call_id)).toEqual(['c1', 'c2', 'c3']);
    expect(written[1]!.content).toContain('[已拒绝] 用户拒绝执行 probe_b');
  });

  it('批次中途停止：全部工具一起中止，之后不写任何副作用、不再推理', async () => {
    const log: ProbeRun[] = [];
    const tools = [probe('probe_a', log, { hang: true }), probe('probe_b', log, { hang: true }), probe('probe_c', log, { hang: true })];
    const { llm, requests } = scriptedLlm([call('c1', 'probe_a'), call('c2', 'probe_b'), call('c3', 'probe_c')]);
    const ctx = await createCtx(llm, tools);
    const task = ctx.brain.delegate('会被停下的并行活', 'default', 'sess_stop');
    await waitFor(() => log.length === 3);
    expect(ctx.brain.cancel(task.id)).toBe(true);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled');
    expect(log.every((run) => run.aborted === true)).toBe(true);
    // 无副作用：没有 tool_result 中间消息、没有 tool_call_log 行、没有第二次推理
    expect((ctx.brain.messages(task.id) ?? []).some((message) => message.kind === 'tool_result')).toBe(false);
    const logged = ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM tool_call_log WHERE tool_call_id IN (?, ?, ?)').get('c1', 'c2', 'c3') as { n: number };
    expect(logged.n).toBe(0);
    expect(requests).toHaveLength(1);
  });

  it('批次中途停止：执行器里并行的子进程一并被杀，停止在宽限内落定', async () => {
    const node = process.execPath;
    const sleepArgs = ['-e', 'setTimeout(() => {}, 20000)'];
    const { llm } = scriptedLlm([call('s1', 'shell', { cmd: node, args: sleepArgs }), call('s2', 'shell', { cmd: node, args: sleepArgs })]);
    const ctx = await createCtx(llm, [], { parallelSafeTools: ['shell'] }, { executor: true });
    const task = ctx.brain.delegate('并行跑两个长命令', 'default', 'sess_exec');
    await waitFor(() => (ctx.brain.messages(task.id) ?? []).some((message) => message.progress?.parallel !== undefined));
    await wait(300); // 两个子进程都起来
    const startedAt = Date.now();
    expect(ctx.brain.cancel(task.id)).toBe(true);
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'cancelled', 6_000);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    // 两个子进程都被杀（远没跑到 20 秒就结束、审计在案），停止后没有任何工具结果冒出来
    await waitFor(() => ctx.executor.listRuns(task.id).length === 2);
    expect(ctx.executor.listRuns(task.id).every((run) => run.durationMs < 5_000 && run.exitCode !== 0)).toBe(true);
    expect((ctx.brain.messages(task.id) ?? []).some((message) => message.kind === 'tool_result')).toBe(false);
  });
});

describe('并行规划 planToolSegments', () => {
  const calls = [call('1', 'a'), call('2', 'b'), call('3', 'x'), call('4', 'c'), call('5', 'ask_user'), call('6', 'd'), call('7', 'e')];
  const safe = (item: LlmToolCall): boolean => ['a', 'b', 'c', 'd', 'e'].includes(item.name);
  it('连续可并行段成批，不可并行的单独成段并隔开前后批次；关闭时逐个成段', () => {
    expect(planToolSegments(calls, safe, true).map((segment) => segment.map((item) => item.name))).toEqual([
      ['a', 'b'],
      ['x'],
      ['c'],
      ['ask_user'],
      ['d', 'e'],
    ]);
    expect(planToolSegments(calls, safe, false)).toHaveLength(calls.length);
  });
});

describe('OpenAI 兼容请求体 parallel_tool_calls', () => {
  function stubFetch(responses: Array<{ status: number; body: unknown }>): Array<Record<string, unknown>> {
    const bodies: Array<Record<string, unknown>> = [];
    let index = 0;
    vi.stubGlobal('fetch', async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const response = responses[Math.min(index, responses.length - 1)]!;
      index += 1;
      // 字符串体原样发（网关的纯文本 / HTML 错误页，不是 JSON）
      if (typeof response.body === 'string') return new Response(response.body, { status: response.status, headers: { 'Content-Type': 'text/html' } });
      return new Response(JSON.stringify(response.body), { status: response.status, headers: { 'Content-Type': 'application/json' } });
    });
    return bodies;
  }
  const ok = { status: 200, body: { choices: [{ message: { content: 'ok' } }] } };
  const tools = [{ type: 'function' as const, function: { name: 'web_search', description: 'x', parameters: { type: 'object', properties: {} } } }];

  it('开关开且带工具：显式 parallel_tool_calls=true；开关关 / 不带工具：请求体不带该字段', async () => {
    const bodies = stubFetch([ok]);
    let parallel = true;
    const client = new OpenAiLlmClient(() => ({ endpoint: 'http://llm.test/v1', model: 'm', timeoutMs: 5_000, parallelToolCalls: parallel }), () => 'k');
    await client.chat([{ role: 'user', content: 'hi' }], tools);
    await client.chat([{ role: 'user', content: 'hi' }]);
    parallel = false;
    await client.chat([{ role: 'user', content: 'hi' }], tools);
    expect(bodies[0]!.parallel_tool_calls).toBe(true);
    expect('parallel_tool_calls' in bodies[1]!).toBe(false);
    expect('parallel_tool_calls' in bodies[2]!).toBe(false);
    expect(bodies[2]!.tools).toBeDefined();
  });

  it('端点 400 拒收 parallel_tool_calls：去掉该字段重发一次成功，之后本进程不再发', async () => {
    const refused = { status: 400, body: { error: { message: "Unrecognized request argument supplied: parallel_tool_calls" } } };
    const bodies = stubFetch([refused, ok, ok]);
    const client = new OpenAiLlmClient(() => ({ endpoint: 'http://llm.test/v1', model: 'm', timeoutMs: 5_000, parallelToolCalls: true }), () => 'k');
    const first = await client.chat([{ role: 'user', content: 'hi' }], tools);
    expect(first.content).toBe('ok');
    await client.chat([{ role: 'user', content: 'again' }], tools);
    expect(bodies.map((body) => 'parallel_tool_calls' in body)).toEqual([true, false, false]);
  });

  it('与该字段无关的 400：去掉重发照样失败就照常报错，且不记住（下一次照样带 parallel_tool_calls）', async () => {
    const unrelated = { status: 400, body: { error: { message: 'messages: field required' } } };
    const bodies = stubFetch([unrelated, unrelated, ok]);
    const client = new OpenAiLlmClient(() => ({ endpoint: 'http://llm.test/v1', model: 'm', timeoutMs: 5_000, parallelToolCalls: true }), () => 'k');
    await expect(client.chat([{ role: 'user', content: 'hi' }], tools)).rejects.toThrow('brain llm http 400: messages: field required');
    await client.chat([{ role: 'user', content: 'again' }], tools);
    expect(bodies.map((body) => 'parallel_tool_calls' in body)).toEqual([true, false, true]);
  });

  it('错误体不是 JSON 的 400 / 422（网关纯文本 / HTML 错误页）：照样去掉 parallel_tool_calls 重发，重发成功才记住', async () => {
    const bodies = stubFetch([{ status: 422, body: '<html><body>422 Unprocessable Entity</body></html>' }, ok, ok]);
    const client = new OpenAiLlmClient(() => ({ endpoint: 'http://llm.test/v1', model: 'm', timeoutMs: 5_000, parallelToolCalls: true }), () => 'k');
    expect((await client.chat([{ role: 'user', content: 'hi' }], tools)).content).toBe('ok');
    await client.chat([{ role: 'user', content: 'again' }], tools);
    expect(bodies.map((body) => 'parallel_tool_calls' in body)).toEqual([true, false, false]);
  });

  it('非 JSON 错误体的报错带上原文片段（不再只有 bad response）', async () => {
    stubFetch([{ status: 401, body: 'Unauthorized: invalid api key' }]);
    const client = new OpenAiLlmClient(() => ({ endpoint: 'http://llm.test/v1', model: 'm', timeoutMs: 5_000, parallelToolCalls: true }), () => 'k');
    await expect(client.chat([{ role: 'user', content: 'hi' }], tools)).rejects.toThrow('brain llm http 401: Unauthorized: invalid api key');
  });

  it('拒收记忆按「端点 + 模型」区分：换模型 / 换端点即复位，重新带上 parallel_tool_calls', async () => {
    const refused = { status: 400, body: { error: { message: 'parallel_tool_calls is not supported' } } };
    const bodies = stubFetch([refused, ok, ok, ok, ok, ok]);
    let settings = { endpoint: 'http://llm.test/v1', model: 'qwen-a', timeoutMs: 5_000, parallelToolCalls: true };
    const client = new OpenAiLlmClient(() => settings, () => 'k');
    await client.chat([{ role: 'user', content: '1' }], tools); // 拒收 → 去掉重发（2 次请求）
    await client.chat([{ role: 'user', content: '2' }], tools); // 记住：不带
    settings = { ...settings, model: 'qwen-b' };
    await client.chat([{ role: 'user', content: '3' }], tools); // 换模型：复位，重新带上
    settings = { ...settings, endpoint: 'http://other.test/v1', model: 'qwen-a' };
    await client.chat([{ role: 'user', content: '4' }], tools); // 换端点：同样复位
    expect(bodies.map((body) => 'parallel_tool_calls' in body)).toEqual([true, false, false, true, true]);
  });
});
