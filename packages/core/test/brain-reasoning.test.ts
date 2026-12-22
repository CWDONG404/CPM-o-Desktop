/**
 * 推理内容采集（LlmChatResponse.reasoning）：
 * - OpenAI 兼容：message.reasoning_content（DeepSeek / Qwen 风格）优先，其次 message.reasoning；空串不带；
 * - Anthropic：thinking 块文本收进 reasoning（display=omitted 的空 thinking 与 redacted_thinking 不收）；
 * - 单条截 ≤8KB（UTF-8 字节、退到字符边界）；对话历史拼装不受影响（只落库 / 展示）。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AnthropicLlmClient, OpenAiLlmClient, truncateUtf8 } from '../src/plugins/brain';
import { parseAnthropicResponse } from '../src/plugins/brain/anthropic-client';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** 起一个只回固定 chat completion 的 OpenAI 兼容桩（真实 fetch 走网络栈，不 stub 全局）。 */
async function chatStub(message: Record<string, unknown>): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
}

function openAi(endpoint: string): OpenAiLlmClient {
  return new OpenAiLlmClient(() => ({ endpoint, model: 'm', timeoutMs: 5_000 }), () => 'k');
}

describe('OpenAI 兼容客户端', () => {
  it('reasoning_content → reasoning；content / tool_calls 照旧', async () => {
    const endpoint = await chatStub({
      content: '结论',
      reasoning_content: '先想一下',
      tool_calls: [{ id: 'c1', function: { name: 'web_search', arguments: '{"q":"x"}' } }],
    });
    const response = await openAi(endpoint).chat([{ role: 'user', content: 'hi' }]);
    expect(response).toEqual({
      content: '结论',
      reasoning: '先想一下',
      toolCalls: [{ id: 'c1', name: 'web_search', arguments: '{"q":"x"}' }],
    });
  });

  it('无 reasoning_content 时读 reasoning；两者都空则不带字段', async () => {
    const fallback = await openAi(await chatStub({ content: 'a', reasoning: '网关风格' })).chat([]);
    expect(fallback.reasoning).toBe('网关风格');
    const none = await openAi(await chatStub({ content: 'a', reasoning_content: '  ' })).chat([]);
    expect('reasoning' in none).toBe(false);
  });

  it('超长推理截 ≤8KB 且不留半个汉字', async () => {
    const response = await openAi(await chatStub({ content: 'a', reasoning_content: '想'.repeat(4_000) })).chat([]);
    expect(Buffer.byteLength(response.reasoning!, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(response.reasoning!).toBe('想'.repeat(Math.floor(8_192 / 3)));
  });
});

describe('Anthropic 客户端', () => {
  it('thinking 块 → reasoning；空 thinking（display=omitted）与 redacted_thinking 不收', () => {
    const parsed = parseAnthropicResponse({
      content: [
        { type: 'thinking', thinking: '第一段推理' },
        { type: 'redacted_thinking' },
        { type: 'thinking', thinking: '' },
        { type: 'text', text: '答案' },
        { type: 'thinking', thinking: '第二段推理' },
        { type: 'tool_use', id: 't1', name: 'calc', input: { a: 1 } },
      ],
    });
    expect(parsed).toEqual({
      content: '答案',
      reasoning: '第一段推理\n\n第二段推理',
      toolCalls: [{ id: 't1', name: 'calc', arguments: '{"a":1}' }],
    });
    expect('reasoning' in parseAnthropicResponse({ content: [{ type: 'text', text: 'x' }] })).toBe(false);
  });

  it('经 fetchImpl 的完整调用同样带出 reasoning', async () => {
    const client = new AnthropicLlmClient(
      () => ({ endpoint: 'https://gw.example.com', model: 'claude-x', timeoutMs: 5_000 }),
      () => 'k',
      async () =>
        new Response(JSON.stringify({ content: [{ type: 'thinking', thinking: '想好了' }, { type: 'text', text: '好' }] }), {
          status: 200,
        }),
    );
    const response = await client.chat([{ role: 'user', content: 'q' }]);
    expect(response).toMatchObject({ content: '好', reasoning: '想好了' });
  });
});

describe('truncateUtf8', () => {
  it('短文本原样；落在多字节字符中间时退到字符起点', () => {
    expect(truncateUtf8('abc', 8)).toBe('abc');
    expect(truncateUtf8('一二三', 7)).toBe('一二'); // 9 字节截到 7 → 退到 6
    expect(truncateUtf8('a😀b', 3)).toBe('a'); // emoji 4 字节，不能截半
  });
});
