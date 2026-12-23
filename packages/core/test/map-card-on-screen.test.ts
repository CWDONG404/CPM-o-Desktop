/**
 * 地图卡片上屏（整栈：真实 bridge + o5-adapter + brain，桩任务模型 + 高德替身，不连任何模型 / 网络）：
 * - 后台 map_search 的路线卡 → delegation.card（带 delegationId，独立卡片行），O5（semantic-v5）与 GPT-Live 两种前台都推；
 *   对应的 tool_result 中间消息不带卡（过程组里不重复一张）；结论说「已显示在屏幕上」不被「说做了没做」守卫补轮；
 * - 子任务里调 map_search：卡片记在顶层任务上，收尾前补推；
 * - 前台 map_search（O5 开关打开时）：地点结果照旧回填 card 交给 show_card、不直推；路线结果直推 delegation.card（会话级），
 *   回填只给摘要；sk- Key 走网关 Bearer。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { interactionServerMessageSchema, type InteractionServerMessage, type O5ClientEvent } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import { createAmapFake } from './fixtures/amap-fake';

const contexts: Context[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));
const GATEWAY_KEY = 'sk-test-gateway-0123456789';
const CONCLUSION = '从大钟寺开车到五道口约 5.3 公里，大概 15 分钟，路线已显示在屏幕上。';

/** 任务模型替身：按调用次序回放脚本（只在测试里）。 */
class ScriptedLlm implements LlmClient {
  readonly requests: LlmMessage[][] = [];
  constructor(private readonly script: LlmChatResponse[]) {}
  async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    this.requests.push(messages);
    return this.script[this.requests.length - 1] ?? { content: CONCLUSION, toolCalls: [] };
  }
}

const mapCall = (id: string, args: Record<string, unknown>): LlmChatResponse => ({
  content: '我查一下路线。',
  toolCalls: [{ id, name: 'map_search', arguments: JSON.stringify(args) }],
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createStack(options: { dialect: 'semantic-v5' | 'gpt-live'; llm: LlmClient; fetchImpl: typeof fetch; frontMapSearch?: boolean; subtasks?: boolean }) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', options.dialect === 'gpt-live' ? 'wss://live.invalid/v1/live/sessions' : 'ws://o5.invalid/v1/realtime');
  ctx.configCenter.set('o5-adapter', 'dialect', options.dialect);
  if (options.frontMapSearch === true) ctx.configCenter.set('o5-adapter', 'mapSearchEnabled', true);
  ctx.configCenter.set('brain', 'warmupEnabled', false);
  if (options.subtasks === true) ctx.configCenter.set('brain', 'subtaskEnabled', true);
  ctx.configCenter.set('interaction', 'amapWebApiKey', GATEWAY_KEY);
  ctx.configCenter.set('interaction', 'amapJsServiceHost', 'https://gw.example.com/v1/services/amap');
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  ctx.plugin(brainPlugin, { llm: options.llm, fetchImpl: options.fetchImpl });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  contexts.push(ctx);
  const messages: InteractionServerMessage[] = [];
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false } });
  await waitFor(() => messages.some((message) => message.type === 'session.state' && message.active));
  const call = (name: string, id: string, args: Record<string, unknown>) =>
    ctx.o5.handleServerEvent({ type: 'response.tool_call.done', tool_call_id: id, name, args_raw: JSON.stringify(args) });
  const resultOf = (id: string) =>
    outbound.find((event): event is Extract<O5ClientEvent, { type: 'input.tool_result' }> => event.type === 'input.tool_result' && event.tool_call_id === id)?.result;
  const cards = () => messages.filter((message): message is Extract<InteractionServerMessage, { type: 'delegation.card' }> => message.type === 'delegation.card');
  return { ctx, messages, outbound, call, resultOf, cards };
}

describe.each(['semantic-v5', 'gpt-live'] as const)('后台 map_search 路线卡上屏（%s 前台）', (dialect) => {
  it('委派 → 后台 map_search → delegation.card（带 delegationId）；tool_result 中间消息不带卡；结论回填，不补轮', async () => {
    const fake = createAmapFake();
    const llm = new ScriptedLlm([mapCall('bg_map_1', { origin: '大钟寺', destination: '五道口', city: '北京' }), { content: CONCLUSION, toolCalls: [] }]);
    const stack = await createStack({ dialect, llm, fetchImpl: fake.fetchImpl });
    stack.call('delegate_task', 'fc_route_1', { message: '看一下从大钟寺到五道口的行车路线或者距离，用高德地图给我展示一下' });
    await waitFor(() => stack.resultOf('fc_route_1') !== undefined);

    const cards = stack.cards();
    expect(cards).toHaveLength(1);
    const frame = cards[0]!;
    expect(interactionServerMessageSchema.safeParse(frame).success).toBe(true);
    const taskId = stack.ctx.brain.list()[0]!.id;
    expect(frame.delegationId).toBe(taskId);
    expect(frame.card).toMatchObject({ type: 'map', title: '大钟寺(地铁站) → 五道口(地铁站)', routes: [{ mode: 'driving', distanceMeters: 5292, durationSeconds: 903 }] });
    // 卡片在结论之前上屏（用户听到「已显示在屏幕上」时已经成立）
    const cardIndex = stack.messages.indexOf(frame);
    const doneIndex = stack.messages.findIndex((message) => message.type === 'delegation.update' && message.status === 'done');
    expect(doneIndex === -1 || cardIndex < doneIndex).toBe(true);
    // 过程消息里的 tool_result 不再挂卡（过程组展开也不重复一张）
    const toolResults = stack.messages.filter(
      (message): message is Extract<InteractionServerMessage, { type: 'delegation.message' }> => message.type === 'delegation.message' && message.kind === 'tool_result',
    );
    expect(toolResults.some((message) => message.content.includes('[map_search]') && message.content.includes('5.3 公里'))).toBe(true);
    expect(toolResults.every((message) => message.card === undefined)).toBe(true);
    // 结论原样回填；说了「已显示在屏幕上」也不被守卫补一轮（真推过上屏卡）
    expect(stack.resultOf('fc_route_1')).toContain('5.3 公里');
    expect(llm.requests).toHaveLength(2);
    // 后台第二轮看到的工具结果里是真实数字
    expect(JSON.stringify(llm.requests[1])).toContain('驾车约 5.3 公里，约 15 分钟');
    // 同一张卡只推一次
    expect(stack.ctx.brain.takeScreenCards(taskId)).toEqual([]);
  });
});

describe('后台子任务里的地图卡', () => {
  it('run_subtask 里调 map_search：卡片记在顶层任务上，收尾前补推（delegationId=顶层任务）', async () => {
    const fake = createAmapFake();
    let subtaskStarted = false;
    const llm: LlmClient = {
      chat: async (messages) => {
        const isChild = messages.some((message) => message.role === 'user' && message.content.includes('子目标：查路线'));
        if (isChild) {
          const answered = messages.some((message) => message.role === 'tool');
          return answered ? { content: '子任务：5.3 公里，15 分钟。', toolCalls: [] } : mapCall('child_map', { origin: '大钟寺', destination: '五道口', city: '北京' });
        }
        const toolTurns = messages.filter((message) => message.role === 'tool').length;
        if (!subtaskStarted) {
          subtaskStarted = true;
          return { content: '', toolCalls: [{ id: 'spawn_1', name: 'run_subtask', arguments: JSON.stringify({ goal: '子目标：查路线 大钟寺 → 五道口（北京）' }) }] };
        }
        return toolTurns > 0 ? { content: CONCLUSION, toolCalls: [] } : { content: '', toolCalls: [] };
      },
    };
    const stack = await createStack({ dialect: 'gpt-live', llm, fetchImpl: fake.fetchImpl, subtasks: true });
    stack.call('delegate_task', 'fc_sub_1', { message: '查一下从大钟寺到五道口怎么走' });
    await waitFor(() => stack.resultOf('fc_sub_1') !== undefined, 5_000);
    const parent = stack.ctx.brain.list().find((task) => task.parentTaskId === undefined)!;
    const cards = stack.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.delegationId).toBe(parent.id);
    expect(cards[0]!.card).toMatchObject({ type: 'map', routes: [{ distanceMeters: 5292 }] });
  });
});

describe('前台 map_search（MiniCPM-o 5.5 开关打开）', () => {
  it('地点：回填 { status, count, card } 交给 show_card，不直推；路线：直推会话级 delegation.card，回填摘要；都走网关 Bearer', async () => {
    const fake = createAmapFake();
    vi.stubGlobal('fetch', fake.fetchImpl);
    const stack = await createStack({ dialect: 'semantic-v5', llm: new ScriptedLlm([]), fetchImpl: fake.fetchImpl, frontMapSearch: true });

    stack.call('map_search', 'fc_poi_1', { query: '咖啡', city: '北京' });
    await waitFor(() => stack.resultOf('fc_poi_1') !== undefined);
    const poi = JSON.parse(stack.resultOf('fc_poi_1')!) as { status: string; count: number; card: { type: string; markers: unknown[] } };
    expect(poi).toMatchObject({ status: 'ok', count: 2, card: { type: 'map' } });
    expect(stack.cards()).toHaveLength(0);

    stack.call('map_search', 'fc_route_2', { origin: '大钟寺', destination: '五道口', city: '北京' });
    await waitFor(() => stack.resultOf('fc_route_2') !== undefined);
    const route = JSON.parse(stack.resultOf('fc_route_2')!) as Record<string, unknown>;
    expect(route).toMatchObject({ status: 'shown', mode: 'driving', distance_meters: 5292, duration_seconds: 903 });
    expect(String(route.summary)).toContain('驾车约 5.3 公里，约 15 分钟');
    expect(stack.resultOf('fc_route_2')!.length).toBeLessThan(2048);
    const cards = stack.cards();
    expect(cards).toHaveLength(1);
    expect(cards[0]!.delegationId).toBeUndefined();
    expect(cards[0]!.card).toMatchObject({ type: 'map', routes: [{ mode: 'driving' }] });
    expect(fake.calls.every((call) => call.headers.authorization === `Bearer ${GATEWAY_KEY}` && !call.url.searchParams.has('key'))).toBe(true);

    stack.call('map_search', 'fc_bad_1', { origin: '大钟寺' });
    await waitFor(() => stack.resultOf('fc_bad_1') !== undefined);
    expect(stack.resultOf('fc_bad_1')).toContain('[参数错误]');
  });

  it('未配 Key：回「未配置」，不发请求、不推卡', async () => {
    const fake = createAmapFake();
    vi.stubGlobal('fetch', fake.fetchImpl);
    const stack = await createStack({ dialect: 'semantic-v5', llm: new ScriptedLlm([]), fetchImpl: fake.fetchImpl, frontMapSearch: true });
    stack.ctx.configCenter.set('interaction', 'amapWebApiKey', '');
    stack.call('map_search', 'fc_unset_1', { origin: '大钟寺', destination: '五道口' });
    await waitFor(() => stack.resultOf('fc_unset_1') !== undefined);
    expect(stack.resultOf('fc_unset_1')).toContain('[未配置]');
    expect(fake.calls).toHaveLength(0);
    expect(stack.cards()).toHaveLength(0);
  });
});
