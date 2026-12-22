/**
 * brain.completeOnce（会话切换的压缩调用入口）：沿用注入客户端；硬超时；给了端点 / 密钥 / 模型则临时建 OpenAI 兼容客户端
 * 并把 max_tokens / temperature 写进请求体；不同源端点没给密钥如实报错；extractJson 剥围栏。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient, LlmMessage } from '../src/plugins/brain';
import { extractJson } from '../src/plugins/brain/complete-once';

const contexts: Context[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const ctx of contexts.splice(0)) await ctx.stop();
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

const MESSAGES: LlmMessage[] = [
  { role: 'system', content: '整理器' },
  { role: 'user', content: '记录' },
];

async function brainWith(llm?: LlmClient) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(brainPlugin, llm !== undefined ? { llm } : {});
  await tick();
  if (!ctx.brain) throw new Error('brain failed to load');
  contexts.push(ctx);
  return ctx;
}

describe('brain.completeOnce', () => {
  it('沿用注入客户端：原样传消息、不带工具，返回正文', async () => {
    const seen: Array<{ messages: LlmMessage[]; tools: unknown }> = [];
    const ctx = await brainWith({
      chat: async (messages, tools) => {
        seen.push({ messages, tools });
        return { content: '{"summary":"ok"}', toolCalls: [] };
      },
    });
    await expect(ctx.brain.completeOnce(MESSAGES, { temperature: 0.2, maxTokens: 1_500 })).resolves.toBe('{"summary":"ok"}');
    expect(seen).toEqual([{ messages: MESSAGES, tools: undefined }]);
  });

  it('硬超时：客户端不理会 signal 也按时放弃；外部取消即刻报错', async () => {
    const ctx = await brainWith({ chat: () => new Promise(() => undefined) });
    await expect(ctx.brain.completeOnce(MESSAGES, { timeoutMs: 20 })).rejects.toThrow('模型调用超时（20ms）');
    const controller = new AbortController();
    controller.abort();
    await expect(ctx.brain.completeOnce(MESSAGES, { signal: controller.signal })).rejects.toThrow('调用已取消');
  });

  it('给了端点 / 密钥 / 模型：临时建 OpenAI 兼容客户端，max_tokens / temperature 进请求体，Bearer 用给的密钥', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      'fetch',
      (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(JSON.stringify({ choices: [{ message: { content: '压缩结果' } }] }), { status: 200 });
      }) as typeof fetch,
    );
    const ctx = await brainWith({ chat: async () => ({ content: '不该走注入客户端', toolCalls: [] }) });
    const text = await ctx.brain.completeOnce(MESSAGES, { endpoint: 'http://other.test/v1/', apiKey: 'k2', model: 'm2', maxTokens: 1_500, temperature: 0.2 });
    expect(text).toBe('压缩结果');
    expect(calls[0]?.url).toBe('http://other.test/v1/chat/completions');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ model: 'm2', messages: MESSAGES, max_tokens: 1_500, temperature: 0.2 });
    expect((calls[0]?.init.headers as Record<string, string>).Authorization).toBe('Bearer k2');
  });

  it('不同源端点没给密钥：如实报错，不把后台模型的密钥发过去', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const ctx = await brainWith({ chat: async () => ({ content: '', toolCalls: [] }) });
    ctx.configCenter.set('brain', 'apiKey', 'brain-key');
    await expect(ctx.brain.completeOnce(MESSAGES, { endpoint: 'http://elsewhere.test/v1' })).rejects.toThrow('需要单独填写该端点的 API Key');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('extractJson：剥围栏 / 前后缀噪声；没有 JSON 抛错', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(extractJson('结果如下：{"a":[1,2]} 以上')).toEqual({ a: [1, 2] });
    expect(() => extractJson('没有')).toThrow();
  });
});
