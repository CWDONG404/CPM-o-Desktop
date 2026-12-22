/**
 * 前台提示词多语种测试的公共装配：内存库 + 配置中心 + o5-adapter / brain / interaction-bridge（连接由测试注入，不真连）。
 * - createLocaleHarness：只装插件，直接调 composeForegroundPrompt / previewForegroundPrompt；
 * - startLocaleSession：再开一个会话（session.start 带 locale），收集发给语音模型的上行事件（session.init / tool_result）。
 */
import { Context } from 'cordis';
import type { InteractionServerMessage, O5ClientEvent, SessionInitEvent, SessionRuntimeContext } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as metricsPlugin from '../src/plugins/metrics';
import * as forkPlugin from '../src/plugins/fork';
import * as taskSessionPlugin from '../src/plugins/task-session';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { LlmClient } from '../src/plugins/brain';

export const tick = () => new Promise((resolve) => setImmediate(resolve));

/** 与 fixtures/foreground-prompt-zh-baseline.json 抓取时同一份运行时值（current_time_iso 由 compose 现取，测试里冻结 Date）。 */
export const FIXED_NOW = '2026-09-14T06:11:03.500Z';

export function fixedRuntime(locale: string): SessionRuntimeContext {
  return {
    sessionId: 'sess_00000000',
    timezone: 'Asia/Shanghai',
    locale,
    utcOffsetMinutes: 480,
    sessionStartedAt: '2026-09-14T06:11:00.000Z',
    currentTimeIso: FIXED_NOW,
    enabledTools: [],
  };
}

/** 默认之外再打开的前台工具开关（「全部工具」场景）。 */
export const EXTRA_TOOL_SWITCHES = ['locationEnabled', 'timeEnabled', 'cardEventEnabled', 'mapSearchEnabled', 'queryTaskProgressEnabled'];

export const CONCLUSION = 'Tomorrow in Beijing will be sunny.';
const stubLlm: LlmClient = { chat: async () => ({ content: CONCLUSION, toolCalls: [] }) };

export async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function createLocaleHarness(contexts: Context[], options: { llm?: LlmClient; memory?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.configCenter.set('o5-adapter', 'backendWsUrl', 'wss://o5.invalid/v1/sessions');
  ctx.plugin(metricsPlugin);
  ctx.plugin(forkPlugin);
  ctx.plugin(taskSessionPlugin);
  ctx.plugin(o5AdapterPlugin);
  if (options.memory) ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, { llm: options.llm ?? stubLlm });
  ctx.plugin(bridgePlugin, { connect: async () => {} });
  await tick();
  if (!ctx.interactionBridge || !ctx.o5 || !ctx.brain) throw new Error('plugins failed to load');
  contexts.push(ctx);
  return ctx;
}

export async function startLocaleSession(ctx: Context, locale: string | undefined) {
  const messages: InteractionServerMessage[] = [];
  const outbound: O5ClientEvent[] = [];
  ctx.o5.onOutbound((event) => outbound.push(event));
  const duplex = ctx.interactionBridge.createDuplex();
  duplex.onMessage((message) => messages.push(message));
  duplex.start();
  duplex.handleClientMessage({ type: 'session.start', options: { muteOnConnect: false, ...(locale !== undefined ? { locale } : {}) } });
  await tick();
  await tick();
  const init = outbound.find((event): event is SessionInitEvent => event.type === 'session.init');
  if (init === undefined) throw new Error('session.init not sent');
  const taskText = init.system.segments.map((segment) => (segment.kind === 'text' ? segment.text : '')).join('');
  return { duplex, messages, outbound, init, taskText };
}

/** JSON 里全部 description 字符串（带路径）。 */
export function descriptionsOf(node: unknown, path = ''): Array<{ path: string; text: string }> {
  if (Array.isArray(node)) return node.flatMap((item, index) => descriptionsOf(item, `${path}.${index}`));
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    key === 'description' && typeof value === 'string' ? [{ path, text: value }] : descriptionsOf(value, `${path}.${key}`),
  );
}

/** harness 真实发给模型的中文标记：英文描述里只允许出现这些 CJK。 */
export const CJK_MARKER_WHITELIST = ['「已备好内容卡片」', '【忽略】', '“后台任务已取消。”'];
export const CJK = /[㐀-鿿]/;

export function hasCjkOutsideMarkers(text: string): boolean {
  const stripped = CJK_MARKER_WHITELIST.reduce((acc, marker) => acc.split(marker).join(''), text);
  return CJK.test(stripped);
}
