/**
 * Anthropic Messages 后台客户端单测（dev_feature anthropic_test.go 用例翻译）：
 * - claude-* 模型名分流；URL 改写（百炼 compatible-mode → /apps/anthropic/v1/messages）；
 * - payload 转换：system 顶层、tool→user tool_result、相邻同角色合并、tools→input_schema、thinking 开关；
 * - 响应解析：text 拼接 + tool_use → arguments 字符串；
 * - 400 自适应降级：cache_control 被拒→去掉重试并记忆；thinking 被拒→去掉重试并记忆；
 * - brain 集成：model=claude-* 且有 key → 请求打到 /v1/messages，ReAct 正常收尾。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import {
  AnthropicLlmClient,
  anthropicMessagesUrl,
  usesAnthropicMessages,
} from '../src/plugins/brain';
import { buildPayload, parseAnthropicResponse } from '../src/plugins/brain/anthropic-client';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const okBody = (text: string) =>
  new Response(JSON.stringify({ content: [{ type: 'text', text }] }), { status: 200 });

describe('分流与 URL 改写', () => {
  it('claude-* 走 Anthropic；其余 OpenAI', () => {
    expect(usesAnthropicMessages('claude-sonnet-4-5')).toBe(true);
    expect(usesAnthropicMessages(' Claude-3-7 ')).toBe(true);
    expect(usesAnthropicMessages('qwen3-32b')).toBe(false);
  });
  it('百炼 compatible-mode → /apps/anthropic/v1/messages；/v1 补 /messages；裸域补 /v1/messages；已 /messages 原样', () => {
    expect(anthropicMessagesUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(
      'https://dashscope.aliyuncs.com/apps/anthropic/v1/messages',
    );
    expect(anthropicMessagesUrl('https://api.anthropic.com/v1/')).toBe('https://api.anthropic.com/v1/messages');
    expect(anthropicMessagesUrl('https://gw.example.com')).toBe('https://gw.example.com/v1/messages');
    expect(anthropicMessagesUrl('https://gw.example.com/x/v1/messages')).toBe('https://gw.example.com/x/v1/messages');
  });
});

describe('payload 转换与响应解析', () => {
  it('system 顶层（带 cache_control）、tool→user tool_result、相邻同角色合并、tools→input_schema、thinking', () => {
    const payload = buildPayload(
      'claude-x',
      [
        { role: 'system', content: '你是后台' },
        { role: 'user', content: '查天气' },
        { role: 'assistant', content: '我查', tool_calls: [{ id: 't1', type: 'function', function: { name: 'web', arguments: '{"q":"bj"}' } }] },
        { role: 'tool', tool_call_id: 't1', content: '晴' },
        { role: 'user', content: '【追加指令】顺便上海' },
      ],
      [{ type: 'function', function: { name: 'web', description: '搜索', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }],
      true,
      true,
    );
    expect(payload.system).toEqual([{ type: 'text', text: '你是后台', cache_control: { type: 'ephemeral' } }]);
    const messages = payload.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1]!.content[1]).toEqual({ type: 'tool_use', id: 't1', name: 'web', input: { q: 'bj' } });
    // tool_result 与其后的 user 文本合并进同一条 user 消息
    expect(messages[2]!.content[0]).toMatchObject({ type: 'tool_result', tool_use_id: 't1', content: '晴' });
    expect(messages[2]!.content[1]).toMatchObject({ type: 'text', text: '【追加指令】顺便上海' });
    expect(payload.tools).toEqual([{ name: 'web', description: '搜索', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }]);
    expect(payload.thinking).toEqual({ type: 'enabled', budget_tokens: 1024 });
  });
  it('响应：text 拼接、tool_use.input 序列化为 arguments 字符串', () => {
    const parsed = parseAnthropicResponse({
      content: [
        { type: 'text', text: '先' },
        { type: 'tool_use', id: 'u1', name: 'web', input: { q: 'sh' } },
        { type: 'text', text: '后' },
      ],
    });
    expect(parsed.content).toBe('先后');
    expect(parsed.toolCalls).toEqual([{ id: 'u1', name: 'web', arguments: '{"q":"sh"}' }]);
  });
});

describe('400 自适应降级', () => {
  it('cache_control 被拒 → 去掉重试并记忆；thinking 被拒 → 去掉重试并记忆；之后不再发', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      const hasCache = JSON.stringify(body.system ?? '').includes('cache_control');
      if (hasCache) return new Response(JSON.stringify({ error: { message: 'cache_control unsupported' } }), { status: 400 });
      if (body.thinking !== undefined) return new Response(JSON.stringify({ error: { message: 'thinking unsupported' } }), { status: 400 });
      return okBody('ok');
    }) as typeof fetch;
    const client = new AnthropicLlmClient(
      () => ({ endpoint: 'https://gw.example.com', model: 'claude-x', timeoutMs: 5_000, enableCache: true, enableThinking: true }),
      () => 'k',
      fetchImpl,
    );
    const first = await client.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
    expect(first.content).toBe('ok');
    expect(bodies).toHaveLength(3); // cache 拒 → thinking 拒 → 成功
    const second = await client.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
    expect(second.content).toBe('ok');
    expect(bodies).toHaveLength(4); // 已记忆：一次成功，不再试 cache/thinking
    expect(JSON.stringify(bodies[3]!.system)).not.toContain('cache_control');
    expect(bodies[3]!.thinking).toBeUndefined();
  });
});

describe('brain 集成分流', () => {
  it('model=claude-* 且有 key → 请求打到 /v1/messages；ReAct 正常收尾', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return okBody('结论来自 Claude');
    }) as typeof fetch;
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(brainPlugin, { fetchImpl });
    await ctx.start();
    contexts.push(ctx);
    ctx.configCenter.set('brain', 'model', 'claude-sonnet-4-5');
    ctx.configCenter.set('brain', 'endpoint', 'https://dashscope.aliyuncs.com/compatible-mode/v1');
    ctx.configCenter.set('brain', 'apiKey', 'sk-test');
    const task = ctx.brain.delegate('问 Claude');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    expect(ctx.brain.observe(task.id)?.result).toBe('结论来自 Claude');
    expect(urls[0]).toBe('https://dashscope.aliyuncs.com/apps/anthropic/v1/messages');
  });
});
