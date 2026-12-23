/**
 * 委派契约 / 委派路由器测试共用的整栈夹具（真实 bridge + o5-adapter + brain，桩 LLM，不连任何模型）：
 * - SteppedLlm：后台任务模型替身，逐请求放行（release / fail），记录每次请求；
 * - RouterStub：委派路由判定替身（BrainConfig.routerLlm），按回调给判定原文，可挂起/抛错/超时；
 * - createHarness：起会话、拿真实 init、提供 delegate()/call()/results() 等观测口。
 * 只在测试代码里（产品代码没有任何替身入口）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, vi } from 'vitest';
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent } from '@cpmo/protocol';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

export const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
export const final = (content: string): LlmChatResponse => ({ content, toolCalls: [] });
export const toolRound = (content = 'Working'): LlmChatResponse => ({
  content,
  toolCalls: [{ id: 'background_call', name: 'no_such_tool', arguments: '{}' }],
});
export const askRound = (question: string, options: string[] = []): LlmChatResponse => ({
  content: '',
  toolCalls: [{ id: 'ask_call', name: 'ask_user', arguments: JSON.stringify({ question, options }) }],
});

export class SteppedLlm implements LlmClient {
  readonly requests: LlmMessage[][] = [];
  private readonly gates: Array<{ resolve: (response: LlmChatResponse) => void; reject: (error: Error) => void }> = [];

  chat(messages: LlmMessage[], _tools: unknown, signal?: AbortSignal): Promise<LlmChatResponse> {
    this.requests.push(messages.map((message) => ({ ...message })));
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal?.removeEventListener('abort', abort);
        const index = this.gates.indexOf(gate);
        if (index >= 0) this.gates.splice(index, 1);
      };
      const gate = {
        resolve: (response: LlmChatResponse) => { cleanup(); resolve(response); },
        reject: (error: Error) => { cleanup(); reject(error); },
      };
      const abort = () => gate.reject(new Error('aborted'));
      this.gates.push(gate);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
  }

  /** 挂起中的后台请求数。 */
  get pending(): number {
    return this.gates.length;
  }

  /** 放行最早挂起的一个请求（默认）或第 index 个。 */
  release(response: LlmChatResponse, index = 0): void {
    const gate = this.gates[index];
    if (!gate) throw new Error('No pending model request');
    gate.resolve(response);
  }

  fail(): void {
    const gate = this.gates[0];
    if (!gate) throw new Error('No pending model request');
    gate.reject(new Error('test model failure'));
  }

  /** 找到首条 user 消息含 needle 的挂起请求下标（并行任务按需求定位放行哪一个）。 */
  indexOf(needle: string): number {
    const pending = this.requests.slice(this.requests.length - this.gates.length);
    return pending.findIndex((messages) => messages.some((message) => message.role === 'user' && message.content.includes(needle)));
  }
}

/** 路由判定替身：decide 回调按请求给模型原文（可 async 挂起或抛错）；requests 留痕。 */
export class RouterStub implements LlmClient {
  readonly requests: LlmMessage[][] = [];
  constructor(public decide: (messages: LlmMessage[]) => string | Promise<string>) {}

  async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    this.requests.push(messages.map((message) => ({ ...message })));
    return { content: await this.decide(messages), toolCalls: [] };
  }
}

/** 判定请求里的任务 id（按需求原文找）。 */
export function taskIdIn(messages: LlmMessage[], needle: string): string | undefined {
  const body = messages.find((message) => message.role === 'user')?.content ?? '';
  const line = body.split('\n').find((item) => item.includes(needle) && item.includes('id=task_'));
  return /id=(task_[A-Za-z0-9]+)/.exec(line ?? '')?.[1];
}

export interface HarnessOptions {
  legacy?: 'db' | 'file';
  maxRounds?: number;
  /** 撞轮数上限时强制收尾（brain.forceFinishOnBudgetExhausted）：缺省不设（用产品默认 true）；传 false 回退「撞顶直接失败」旧语义。 */
  forceFinish?: boolean;
  longPrompt?: boolean;
  progress?: boolean;
  /** off=路由器关闭（旧行为）；fallback=开启但没有判定模型（规则回落）；RouterStub=开启且注入判定替身。 */
  router?: 'off' | 'fallback' | RouterStub;
  /** brain-router 其余配置（maxParallelTasks / timeoutMs / mode——缺省是产品默认的 hybrid）。 */
  routerConfig?: Record<string, unknown>;
  /** 装配 user-prompt（ask_user / 授权卡）。 */
  userPrompt?: boolean;
  /** interaction 配置（voicePromptMode / proactiveProgress …）。 */
  interaction?: Record<string, unknown>;
  /** 插件装好、会话开始前的钩子（如把方言能力 textChannelSupported 打桩成 true）。 */
  beforeSession?: (ctx: Context) => void;
}

const resources: Array<{ ctx: Context; directory: string; stop: () => void }> = [];

/** afterEach 里调：停会话、收掉残留任务、停插件、删临时目录。 */
export async function cleanupHarnesses(): Promise<void> {
  for (const { ctx, directory, stop } of resources.splice(0)) {
    stop();
    for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
    await ctx.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

export async function createHarness(options: HarnessOptions = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-delegation-test-'));
  const ctx = new Context();
  const resource = { ctx, directory, stop: () => {} };
  resources.push(resource);
  // Isolate configuration and storage; never connect a real model.
  ctx.configFile = path.join(directory, 'config.json');
  if (options.legacy === 'file') {
    fs.writeFileSync(ctx.configFile, JSON.stringify({
      brain: { pipeMode: false }, 'o5-adapter': { delegationControlEnabled: true },
    }));
  }
  ctx.plugin(SqliteService, { path: ':memory:' });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'ws://o5.invalid/v1/realtime'); // 连接由测试注入，端点只需「已配置」
  ctx.configCenter.set('brain', 'warmupEnabled', false);
  ctx.configCenter.set('brain', 'systemPrompt', 'Custom background prompt');
  if (options.progress !== undefined) ctx.configCenter.set('o5-adapter', 'queryTaskProgressEnabled', options.progress);
  if (options.legacy === 'db') {
    ctx.configCenter.set('brain', 'pipeMode', false);
    ctx.configCenter.set('o5-adapter', 'delegationControlEnabled', true);
  }
  if (options.maxRounds) ctx.configCenter.set('brain', 'maxRounds', options.maxRounds);
  if (options.forceFinish !== undefined) ctx.configCenter.set('brain', 'forceFinishOnBudgetExhausted', options.forceFinish);
  if (options.longPrompt) {
    ctx.configCenter.set('interaction', 'taskPrompt', 'Custom front prompt '.repeat(400));
    ctx.configCenter.set('interaction', 'delegationContract', 'Custom delegation rules');
    // 2026-10-16 起任务提示词前面多了约 990 字的双工协议，1000 的预算只够协议本身，放到 3000 才轮得到自定义任务提示词
    ctx.configCenter.set('interaction', 'contextMaxChars', 3000);
  }
  if (options.router === 'off') ctx.configCenter.set('brain-router', 'enabled', false);
  for (const [key, value] of Object.entries(options.routerConfig ?? {})) ctx.configCenter.set('brain-router', key, value);
  for (const [key, value] of Object.entries(options.interaction ?? {})) ctx.configCenter.set('interaction', key, value);
  const llm = new SteppedLlm();
  const routerLlm = options.router instanceof RouterStub ? options.router : undefined;
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm, ...(routerLlm !== undefined ? { routerLlm } : {}) });
  if (options.userPrompt) ctx.plugin(userPromptPlugin);
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  options.beforeSession?.(ctx);
  const events: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  // startSession rebuilds the transport; observe the real init builder before that reset.
  const buildInit = vi.spyOn(ctx.o5, 'buildInit');
  const duplex = ctx.interactionBridge.createDuplex();
  resource.stop = () => duplex.stop();
  duplex.onMessage((event) => events.push(event));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await vi.waitFor(() => expect(events.some((event) => event.type === 'session.state' && event.active)).toBe(true));
  ctx.o5.ws.onOutbound((event) => outbound.push(event));
  const call = (name: string, id: string, args: Record<string, unknown> | string) => ctx.o5.handleServerEvent({
    type: 'response.tool_call.done', tool_call_id: id, name,
    args_raw: typeof args === 'string' ? args : JSON.stringify(args),
  });
  const delegate = (id: string, args: Record<string, unknown> | string) => call('delegate_task', id, args);
  const results = () => outbound.filter((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result');
  const resultOf = (id: string) => results().find((result) => result.tool_call_id === id)?.result;
  const init = buildInit.mock.results[0]?.value as ReturnType<typeof ctx.o5.buildInit> | undefined;
  buildInit.mockRestore();
  if (init?.type !== 'session.init') throw new Error('Missing actual session initialization');
  const sessionId = (events.find((event) => event.type === 'session.state' && event.active) as { sessionId?: string } | undefined)?.sessionId ?? '';
  return { ctx, llm, routerLlm, delegate, call, results, resultOf, init, duplex, events, outbound, sessionId };
}

export type Harness = Awaited<ReturnType<typeof createHarness>>;

export async function advance(h: Harness, response: LlmChatResponse = toolRound()) {
  const count = h.llm.requests.length;
  h.llm.release(response);
  await vi.waitFor(() => expect(h.llm.requests).toHaveLength(count + 1));
}

/** 每个 tool_call_id 恰好闭合一次（红线 §14.9）。 */
export function expectEachClosedOnce(h: Harness, ids: string[]): void {
  const closed = h.results().map((result) => result.tool_call_id);
  expect([...closed].sort()).toEqual([...ids].sort());
}
