/**
 * 委派路由判定客户端（RouterLlmClient）与 brain.routerComplete：
 * - OpenAI 兼容：无工具、temperature 0、max_tokens 256（4096 上下文预算）、模型可被 brain-router.model 覆盖；
 * - 判定端点 / key 可单独配（brain-router.baseUrl / apiKey），留空继承任务模型；不同源的端点不继承任务模型的 key；
 * - 关思考（disableThinking）：按模型带关思考参数；端点拒收（400 / 422，错误体不是 JSON 也认）去掉重发并按「端点 + 模型」记住；
 * - temperature 被点名拒收（claude-sonnet-5「temperature is deprecated」）：去掉重发、记住、打 warn；
 * - claude-* 走 Anthropic Messages（system 顶层、x-api-key）；
 * - routerComplete 硬超时（客户端不理会 signal 也按时放弃）；只注入任务模型替身时判定模型视为不可用。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { ROUTER_MAX_TOKENS, RouterLlmClient, thinkingOffParams } from '../src/plugins/brain/router-llm';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

function fakeFetch(body: unknown, calls: Array<{ url: string; init: RequestInit }>): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

const MESSAGES = [
  { role: 'system' as const, content: '判定规则' },
  { role: 'user' as const, content: '任务列表 + 新消息' },
];

describe('RouterLlmClient', () => {
  it('OpenAI 兼容：/chat/completions，temperature 0、max_tokens 小、不带工具', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new RouterLlmClient(
      () => ({ endpoint: 'http://llm.test/v1/', model: 'fast-router' }),
      () => 'k-1',
      fakeFetch({ choices: [{ message: { content: '{"route":"new"}' } }] }, calls),
    );
    const response = await client.chat(MESSAGES);
    expect(response.content).toBe('{"route":"new"}');
    expect(calls[0]!.url).toBe('http://llm.test/v1/chat/completions');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toEqual({ model: 'fast-router', messages: MESSAGES, temperature: 0, max_tokens: ROUTER_MAX_TOKENS });
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer k-1');
  });

  it('claude-*：Anthropic Messages（system 顶层、max_tokens 小）', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = new RouterLlmClient(
      () => ({ endpoint: 'https://api.anthropic.test', model: 'claude-haiku' }),
      () => 'k-2',
      fakeFetch({ content: [{ type: 'text', text: '{"route":"query"}' }] }, calls),
    );
    expect((await client.chat(MESSAGES)).content).toBe('{"route":"query"}');
    expect(calls[0]!.url).toBe('https://api.anthropic.test/v1/messages');
    const body = JSON.parse(String(calls[0]!.init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ model: 'claude-haiku', max_tokens: ROUTER_MAX_TOKENS, temperature: 0 });
    expect(body.system).toEqual([{ type: 'text', text: '判定规则' }]);
    expect(body.tools).toBeUndefined();
    expect((calls[0]!.init.headers as Record<string, string>)['x-api-key']).toBe('k-2');
  });

  it('HTTP 失败抛错（调用方回落规则判定）', async () => {
    const client = new RouterLlmClient(
      () => ({ endpoint: 'http://llm.test/v1', model: 'm' }),
      () => '',
      (async () => new Response('{"error":{"message":"bad"}}', { status: 500 })) as typeof fetch,
    );
    await expect(client.chat(MESSAGES)).rejects.toThrow('router llm http 500');
  });
});

/** 按脚本逐次回应的 fetch：返回体可以是任意文本（非 JSON 错误体）。 */
function scriptedFetch(replies: Array<{ status: number; body: string }>, calls: Array<Record<string, unknown>>): typeof fetch {
  return (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const reply = replies.shift() ?? { status: 200, body: JSON.stringify({ choices: [{ message: { content: '{"route":"new"}' } }] }) };
    return new Response(reply.body, { status: reply.status });
  }) as typeof fetch;
}

describe('RouterLlmClient · 关思考与 temperature 自适应', () => {
  it('max_tokens 256（一行 JSON 关思考后 20–30 token；整个请求要放得进 4096 上下文的小模型）', () => {
    expect(ROUTER_MAX_TOKENS).toBe(256);
  });

  it('disableThinking：GLM 带 thinking:{type:"disabled"}、Qwen 两种写法一起带（百炼顶层 enable_thinking + vLLM chat_template_kwargs）；关掉开关或认不出的模型不带', async () => {
    expect(thinkingOffParams('glm-5.2')).toEqual({ thinking: { type: 'disabled' } });
    expect(thinkingOffParams('qwen3-235b-a22b')).toEqual({ enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
    // 自部署的 Qwen 微调（名字里带 qwen）同样认得出：只认 chat_template_kwargs 的 vLLM 部署也关得掉
    expect(thinkingOffParams('judge-qwen35-9b')).toEqual({ enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
    expect(thinkingOffParams('gpt-5-mini')).toBeUndefined();
    const calls: Array<Record<string, unknown>> = [];
    let settings = { endpoint: 'http://llm.test/v1', model: 'glm-5.2', disableThinking: true };
    const client = new RouterLlmClient(() => settings, () => 'k', scriptedFetch([], calls));
    await client.chat(MESSAGES);
    expect(calls.at(-1)).toMatchObject({ thinking: { type: 'disabled' }, temperature: 0, max_tokens: 256 });
    settings = { ...settings, disableThinking: false };
    await client.chat(MESSAGES);
    expect(calls.at(-1)?.thinking).toBeUndefined();
  });

  it('端点拒收关思考参数（400，错误体不是 JSON）：去掉重发一次并记住；换模型后复位', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];
    let settings = { endpoint: 'http://llm.test/v1', model: 'glm-5.2', disableThinking: true };
    const client = new RouterLlmClient(
      () => settings,
      () => 'k',
      scriptedFetch([{ status: 400, body: 'Unrecognized request argument supplied: thinking' }], calls),
      (message) => warnings.push(message),
    );
    expect((await client.chat(MESSAGES)).content).toBe('{"route":"new"}');
    expect(calls.map((body) => body.thinking !== undefined)).toEqual([true, false]);
    expect(warnings[0]).toContain('关思考参数');
    await client.chat(MESSAGES); // 记住了：不再带
    expect(calls.at(-1)?.thinking).toBeUndefined();
    settings = { ...settings, model: 'glm-5.3-flash' }; // 换模型：复位，重新试一次关思考
    await client.chat(MESSAGES);
    expect(calls.at(-1)?.thinking).toEqual({ type: 'disabled' });
  });

  it('temperature 被点名拒收（claude-sonnet-5「temperature is deprecated」）：去掉重发、记住、打 warn', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];
    const client = new RouterLlmClient(
      () => ({ endpoint: 'https://api.anthropic.test', model: 'claude-sonnet-5', disableThinking: true }),
      () => 'k',
      scriptedFetch(
        [
          { status: 400, body: '上游服务错误[400]: {"type":"error","error":{"type":"invalid_request_error","message":"`temperature` is deprecated for this model."}}' },
          { status: 200, body: JSON.stringify({ content: [{ type: 'text', text: '{"route":"query"}' }] }) },
          { status: 200, body: JSON.stringify({ content: [{ type: 'text', text: '{"route":"new"}' }] }) },
        ],
        calls,
      ),
      (message) => warnings.push(message),
    );
    expect((await client.chat(MESSAGES)).content).toBe('{"route":"query"}');
    expect(calls.map((body) => body.temperature)).toEqual([0, undefined]);
    expect(calls[1]?.thinking).toBeUndefined(); // Anthropic 路径不带关思考参数
    expect(warnings.some((message) => message.includes('temperature'))).toBe(true);
    await client.chat(MESSAGES);
    expect(calls.at(-1)?.temperature).toBeUndefined();
  });

  it('不点名的 400（关思考参数）：去掉重发；重发也失败就照常抛错且不记住，重发成功才记住', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const warnings: string[] = [];
    const client = new RouterLlmClient(
      () => ({ endpoint: 'http://llm.test/v1', model: 'glm-5.2', disableThinking: true }),
      () => 'k',
      scriptedFetch(
        [
          { status: 400, body: 'Bad Request' },
          { status: 400, body: 'Bad Request' }, // 去掉关思考参数也照样 400：不是它的问题
          { status: 422, body: '<html>422</html>' },
          // 去掉后成功：确认是关思考参数被拒，记住
        ],
        calls,
      ),
      (message) => warnings.push(message),
    );
    await expect(client.chat(MESSAGES)).rejects.toThrow('router llm http 400');
    expect(calls.map((body) => body.thinking !== undefined)).toEqual([true, false]);
    expect(warnings).toEqual([]);
    expect((await client.chat(MESSAGES)).content).toBe('{"route":"new"}'); // 没记住：照样先带
    expect(calls.map((body) => body.thinking !== undefined)).toEqual([true, false, true, false]);
    expect(warnings[0]).toContain('关思考参数');
    await client.chat(MESSAGES);
    expect(calls.at(-1)?.thinking).toBeUndefined();
  });

  it('其它 400（没有可去掉的可选参数）照常抛错，不重发', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = new RouterLlmClient(
      () => ({ endpoint: 'http://llm.test/v1', model: 'gpt-5-mini', disableThinking: true }),
      () => 'k',
      scriptedFetch([{ status: 400, body: 'model not found' }], calls),
    );
    await expect(client.chat(MESSAGES)).rejects.toThrow('router llm http 400');
    expect(calls).toHaveLength(1);
  });
});

async function createBrain(config: brainPlugin.BrainConfig): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, config);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('brain.routerComplete', () => {
  const stubLlm: LlmClient = { chat: async () => ({ content: 'x', toolCalls: [] }) };

  it('只注入任务模型替身时判定模型不可用（不会把判定打到替身上）；注入判定客户端后可用', async () => {
    const onlyTask = await createBrain({ llm: stubLlm });
    expect(onlyTask.brain.routerLlmAvailable).toBe(false);
    await expect(onlyTask.brain.routerComplete(MESSAGES)).rejects.toThrow('路由判定模型不可用');
    const withRouter = await createBrain({ llm: stubLlm, routerLlm: { chat: async () => ({ content: '{"route":"new"}', toolCalls: [] }) } });
    expect(withRouter.brain.routerLlmAvailable).toBe(true);
    await expect(withRouter.brain.routerComplete(MESSAGES)).resolves.toBe('{"route":"new"}');
  });

  it('硬超时：判定客户端不理会 signal 也在 brain-router.timeoutMs 后放弃', async () => {
    const ctx = await createBrain({ llm: stubLlm, routerLlm: { chat: () => new Promise(() => {}) } });
    ctx.configCenter.set('brain-router', 'timeoutMs', 200);
    const started = Date.now();
    await expect(ctx.brain.routerComplete(MESSAGES)).rejects.toThrow('路由判定超时');
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('真实端点：没配 key 不可用；配了 key 可用，模型留空用任务模型、填了用判定模型', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ctx = await createBrain({ fetchImpl: fakeFetch({ choices: [{ message: { content: '{"route":"new"}' } }] }, calls) });
    const savedKey = process.env.BRAIN_API_KEY;
    delete process.env.BRAIN_API_KEY;
    try {
      expect(ctx.brain.routerLlmAvailable).toBe(false);
      ctx.configCenter.set('brain', 'apiKey', 'k-real');
      ctx.configCenter.set('brain', 'model', 'qwen-big');
      expect(ctx.brain.routerLlmAvailable).toBe(true);
      await ctx.brain.routerComplete(MESSAGES);
      expect((JSON.parse(String(calls[0]!.init.body)) as { model: string }).model).toBe('qwen-big');
      ctx.configCenter.set('brain-router', 'model', 'qwen-fast');
      await ctx.brain.routerComplete(MESSAGES);
      expect((JSON.parse(String(calls[1]!.init.body)) as { model: string }).model).toBe('qwen-fast');
      // 默认关思考（brain-router.disableThinking=true）：Qwen 系带 enable_thinking:false + chat_template_kwargs；关掉开关就不带
      expect(JSON.parse(String(calls[1]!.init.body))).toMatchObject({ enable_thinking: false, chat_template_kwargs: { enable_thinking: false } });
      ctx.configCenter.set('brain-router', 'disableThinking', false);
      await ctx.brain.routerComplete(MESSAGES);
      expect((JSON.parse(String(calls[2]!.init.body)) as Record<string, unknown>).enable_thinking).toBeUndefined();
      expect((JSON.parse(String(calls[2]!.init.body)) as Record<string, unknown>).chat_template_kwargs).toBeUndefined();
      // 默认判定超时 5000ms（思考型模型关思考后约 2–3s）
      expect(ctx.configCenter.get('brain-router', 'timeoutMs', 0)).toBe(5_000);
    } finally {
      if (savedKey !== undefined) process.env.BRAIN_API_KEY = savedKey;
    }
  });

  /** 起一个配好任务模型端点 + key 的 brain，记录每次判定请求的 url / 鉴权头。 */
  async function brainWithRouterCalls() {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const ctx = await createBrain({ fetchImpl: fakeFetch({ choices: [{ message: { content: '{"route":"new"}' } }] }, calls) });
    ctx.configCenter.set('brain', 'endpoint', 'https://task.example/v1');
    ctx.configCenter.set('brain', 'model', 'task-model');
    ctx.configCenter.set('brain', 'apiKey', 'k-task');
    const auth = (index: number) => (calls[index]!.init.headers as Record<string, string>).Authorization;
    const model = (index: number) => (JSON.parse(String(calls[index]!.init.body)) as { model: string }).model;
    return { ctx, calls, auth, model };
  }

  it('判定端点 / 模型 / key 留空全继承任务模型；同源的判定端点继承任务模型的 key', async () => {
    const savedRouterKey = process.env.BRAIN_ROUTER_API_KEY;
    delete process.env.BRAIN_ROUTER_API_KEY;
    try {
      const { ctx, calls, auth, model } = await brainWithRouterCalls();
      expect(ctx.configCenter.get('brain-router', 'mode', '')).toBe('hybrid'); // 默认混合模式
      await ctx.brain.routerComplete(MESSAGES);
      expect(calls[0]!.url).toBe('https://task.example/v1/chat/completions');
      expect(auth(0)).toBe('Bearer k-task');
      expect(model(0)).toBe('task-model');
      // 同源换路径（同一个服务的另一个基地址）：照样继承 key
      ctx.configCenter.set('brain-router', 'baseUrl', 'https://task.example/compatible/v1');
      ctx.configCenter.set('brain-router', 'model', 'router-9b');
      await ctx.brain.routerComplete(MESSAGES);
      expect(calls[1]!.url).toBe('https://task.example/compatible/v1/chat/completions');
      expect(auth(1)).toBe('Bearer k-task');
      expect(model(1)).toBe('router-9b');
    } finally {
      if (savedRouterKey !== undefined) process.env.BRAIN_ROUTER_API_KEY = savedRouterKey;
    }
  });

  it('不同源的判定端点不继承任务模型的 key：没单独配 key 就判定模型不可用（不发请求），配了用自己的', async () => {
    const savedRouterKey = process.env.BRAIN_ROUTER_API_KEY;
    delete process.env.BRAIN_ROUTER_API_KEY;
    try {
      const { ctx, calls, auth } = await brainWithRouterCalls();
      ctx.configCenter.set('brain-router', 'baseUrl', 'https://router.example/v1');
      expect(ctx.brain.routerLlmAvailable).toBe(false);
      await expect(ctx.brain.routerComplete(MESSAGES)).rejects.toThrow('判定端点与任务模型不同源');
      expect(calls).toHaveLength(0); // 任务模型的 key 绝不发往别家端点
      // 环境变量 BRAIN_ROUTER_API_KEY 兜底
      process.env.BRAIN_ROUTER_API_KEY = 'k-router-env';
      expect(ctx.brain.routerLlmAvailable).toBe(true);
      await ctx.brain.routerComplete(MESSAGES);
      expect(calls[0]!.url).toBe('https://router.example/v1/chat/completions');
      expect(auth(0)).toBe('Bearer k-router-env');
      // 设置页填的 key 优先于环境变量
      ctx.configCenter.set('brain-router', 'apiKey', 'k-router');
      await ctx.brain.routerComplete(MESSAGES);
      expect(auth(1)).toBe('Bearer k-router');
      // 判定端点留空、只填了判定 key：任务模型端点 + 判定自己的 key（显式配置优先于继承）
      ctx.configCenter.set('brain-router', 'baseUrl', '');
      await ctx.brain.routerComplete(MESSAGES);
      expect(calls[2]!.url).toBe('https://task.example/v1/chat/completions');
      expect(auth(2)).toBe('Bearer k-router');
    } finally {
      if (savedRouterKey !== undefined) process.env.BRAIN_ROUTER_API_KEY = savedRouterKey;
      else delete process.env.BRAIN_ROUTER_API_KEY;
    }
  });

  it('brain-router.apiKey 是密钥字段：描述 / 注册表输出一律脱敏', async () => {
    const { ctx } = await brainWithRouterCalls();
    ctx.configCenter.set('brain-router', 'apiKey', 'sk-router-raw-secret-123');
    expect(ctx.configRegistry.get('brain-router')?.uiHints.apiKey?.secret).toBe(true);
    const described = JSON.stringify(ctx.configRegistry.describeAll(ctx.configCenter));
    expect(described).not.toContain('sk-router-raw-secret-123');
    expect(described).not.toContain('k-task');
  });

  it('sameOrigin：协议 + 主机 + 端口相同才算同源；解析不了按去尾斜杠逐字比较', () => {
    expect(brainPlugin.sameOrigin('https://a.example/v1', 'https://a.example/other/v1/')).toBe(true);
    expect(brainPlugin.sameOrigin('https://a.example/v1', 'http://a.example/v1')).toBe(false);
    expect(brainPlugin.sameOrigin('https://a.example:8443/v1', 'https://a.example/v1')).toBe(false);
    expect(brainPlugin.sameOrigin('https://llm-a.example/v1', 'https://llm-b.example/v1')).toBe(false);
    expect(brainPlugin.sameOrigin('not a url/', 'not a url')).toBe(true);
  });
});
