/**
 * Anthropic Messages 后台客户端（照 Go 版服务端 brain/anthropic.go 翻译）。
 *
 * 为什么需要第二个协议：百炼上的 Claude checkpoint 拒绝 OpenAI /chat/completions
 * （错误码 102503），只接受 Anthropic 原生 /v1/messages；官方 Anthropic 端点同理。
 * brain 层按模型名 claude-* 前缀自动分流到本客户端，配置面不变（endpoint/model/apiKey 复用）。
 *
 * 与 OpenAI 客户端的差异全部收敛在本文件：
 * - URL：DashScope compatible-mode 基地址改写为 /apps/anthropic/v1/messages；其余基地址补 /v1/messages；
 * - 消息：system 抽成顶层 system blocks；tool 角色转 user + tool_result block；相邻同角色合并；
 * - 工具：OpenAI function 清单 → {name, description, input_schema}；
 * - 响应：content blocks 里 text 拼接、tool_use 转 LlmToolCall（arguments 序列化回字符串，与 ReAct 现有解析一致）；
 *   thinking 块文本收进 reasoning（只落库 / 展示，不回灌历史；新模型默认 display=omitted 时文本为空即不记）；
 * - 自适应降级：400 且带 cache_control → 记忆 cacheRefused 去掉重试；400 且带 thinking → 记忆 thinkRefused 去掉重试。
 * 不做流式（brain ReAct 现有契约是整段响应；结论 live 流式列为 P2 单独项）。
 */
import type { ToolDefinition } from '@cpmo/protocol';
import type { LlmChatResponse, LlmClient, LlmMessage, LlmToolCall } from './index';
import { boundReasoning } from './task-events';
import { anthropicMediaBlocks, retainRecentMedia } from './llm-media';

const ANTHROPIC_VERSION = '2023-06-01';
const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;
const ANTHROPIC_THINK_BUDGET = 1024;

/** 模型名判定：claude-* 走 Anthropic Messages 协议。 */
export function usesAnthropicMessages(model: string): boolean {
  return model.trim().toLowerCase().startsWith('claude');
}

/**
 * 基地址 → /v1/messages 完整 URL：
 * - DashScope compatible-mode（…/compatible-mode/v1）→ …/apps/anthropic/v1/messages；
 * - 已以 /v1 结尾 → 补 /messages；已以 /messages 结尾 → 原样；
 * - 其余 → 补 /v1/messages。
 */
export function anthropicMessagesUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/messages')) return trimmed;
  const dashscope = trimmed.match(/^(https?:\/\/[^/]*dashscope[^/]*)\/compatible-mode\/v1$/i);
  if (dashscope !== null) return `${dashscope[1]}/apps/anthropic/v1/messages`;
  if (trimmed.endsWith('/v1')) return `${trimmed}/messages`;
  return `${trimmed}/v1/messages`;
}

interface AnthropicBlock {
  type: string;
  text?: string;
  /** type=thinking 的推理文本（redacted_thinking 只有加密 data，不可读，忽略）。 */
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicBlock[];
  error?: { message?: string; type?: string };
  message?: string;
}

export interface AnthropicClientSettings {
  endpoint: string;
  model: string;
  timeoutMs: number;
  /** 是否请求 extended thinking（400 拒绝后自动记忆关闭）。 */
  enableThinking?: boolean;
  /** 是否给 system 段加 cache_control（400 拒绝后自动记忆关闭）。 */
  enableCache?: boolean;
}

export class AnthropicLlmClient implements LlmClient {
  private cacheRefused = false;
  private thinkRefused = false;

  constructor(
    private readonly settings: () => AnthropicClientSettings,
    private readonly apiKey: () => string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async chat(messages: LlmMessage[], tools?: ToolDefinition[], signal?: AbortSignal): Promise<LlmChatResponse> {
    const settings = this.settings();
    let useCache = settings.enableCache === true && !this.cacheRefused;
    let useThink = settings.enableThinking === true && !this.thinkRefused;
    for (;;) {
      const { status, body } = await this.post(settings, messages, tools, useCache, useThink, signal);
      if (status === 400 && useCache) {
        this.cacheRefused = true; // 端点不认 cache_control：本进程内不再发
        useCache = false;
        continue;
      }
      if (status === 400 && useThink) {
        this.thinkRefused = true; // 端点不认 thinking：本进程内不再发
        useThink = false;
        continue;
      }
      if (status >= 300 || body === null) {
        const reason = body?.error?.message ?? body?.message ?? 'bad response';
        throw new Error(`brain llm http ${status}: ${reason}`);
      }
      return parseAnthropicResponse(body);
    }
  }

  private async post(
    settings: AnthropicClientSettings,
    messages: LlmMessage[],
    tools: ToolDefinition[] | undefined,
    useCache: boolean,
    useThink: boolean,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: AnthropicResponse | null }> {
    const timeoutSignal = AbortSignal.timeout(settings.timeoutMs);
    const key = this.apiKey();
    const response = await this.fetchImpl(anthropicMessagesUrl(settings.endpoint), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'anthropic-version': ANTHROPIC_VERSION,
        // 两个头都带：官方端点认 x-api-key，部分网关只认 Bearer
        ...(key !== '' ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(buildPayload(settings.model, messages, tools, useCache, useThink)),
      signal: signal !== undefined ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
    });
    const body = (await response.json().catch(() => null)) as AnthropicResponse | null;
    return { status: response.status, body };
  }
}

/** OpenAI 形状消息 → Anthropic payload（system 顶层、tool→user tool_result、相邻同角色合并）。 */
export function buildPayload(
  model: string,
  messages: LlmMessage[],
  tools: ToolDefinition[] | undefined,
  useCache: boolean,
  useThink: boolean,
): Record<string, unknown> {
  const system: Array<Record<string, unknown>> = [];
  const converted: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
  const append = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>): void => {
    if (blocks.length === 0) return;
    const last = converted[converted.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else converted.push({ role, content: blocks });
  };
  for (const message of retainRecentMedia(messages)) {
    const media = anthropicMediaBlocks(message);
    switch (message.role) {
      case 'system':
        system.push(textBlock(message.content, useCache));
        break;
      case 'assistant': {
        const blocks: Array<Record<string, unknown>> = [];
        if (message.content.trim() !== '') blocks.push(textBlock(message.content, false));
        for (const call of message.tool_calls ?? []) {
          blocks.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseArgs(call.function.arguments) });
        }
        append('assistant', blocks);
        break;
      }
      case 'tool':
        append('user', [{
          type: 'tool_result',
          tool_use_id: message.tool_call_id ?? '',
          content: media.length > 0 ? [{ type: 'text', text: message.content }, ...media] : message.content,
        }]);
        break;
      default:
        append('user', [textBlock(message.content, false), ...media]);
    }
  }
  const payload: Record<string, unknown> = {
    model,
    messages: converted,
    max_tokens: ANTHROPIC_DEFAULT_MAX_TOKENS,
  };
  if (system.length > 0) payload.system = system;
  const anthropicTools = (tools ?? []).map((tool) => ({
    name: tool.function.name,
    ...(tool.function.description !== undefined ? { description: tool.function.description } : {}),
    input_schema: tool.function.parameters ?? { type: 'object', properties: {} },
  }));
  if (anthropicTools.length > 0) payload.tools = anthropicTools;
  if (useThink) payload.thinking = { type: 'enabled', budget_tokens: ANTHROPIC_THINK_BUDGET };
  return payload;
}

function textBlock(text: string, cache: boolean): Record<string, unknown> {
  return { type: 'text', text, ...(cache ? { cache_control: { type: 'ephemeral' } } : {}) };
}

function parseArgs(raw: string): unknown {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Anthropic 响应 → brain 通用形状（tool_use.input 序列化回字符串，与 OpenAI 路径的 arguments 一致）。 */
export function parseAnthropicResponse(body: AnthropicResponse): LlmChatResponse {
  let content = '';
  const toolCalls: LlmToolCall[] = [];
  const thoughts: string[] = [];
  for (const block of body.content ?? []) {
    if (block.type === 'text') content += block.text ?? '';
    else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim() !== '') {
      thoughts.push(block.thinking);
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id ?? `call_${toolCalls.length}`,
        name: block.name ?? '',
        arguments: JSON.stringify(block.input ?? {}),
      });
    }
  }
  const reasoning = boundReasoning(thoughts.join('\n\n'));
  return { content, toolCalls, ...(reasoning !== undefined ? { reasoning } : {}) };
}
