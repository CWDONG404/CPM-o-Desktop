/**
 * Claude Code stream-json 消息（system/init、assistant、user、result）→ 归一化事件。
 * grok 的 streaming-messages-json 与它同形，generic 驱动也认这种形状，三家共用。
 */
import { arr, contentText, isObject, num, obj, snippet, str, type Json } from './common';
import type { AgentSessionIO } from './types';

/** Claude stream-json（及 grok streaming-messages-json）消息 → 归一化事件。 */
export function emitClaudeMessage(json: Json, io: AgentSessionIO): void {
  const type = str(json.type);
  if (type === 'system') {
    const sessionId = str(json.session_id);
    if (json.subtype === 'init' && sessionId !== undefined && sessionId !== '') io.emit({ kind: 'session', sessionId });
    return;
  }
  // 子 Agent（Task 工具）内部的消息带 parent_tool_use_id：不混进主对话的进度与产出
  if (typeof json.parent_tool_use_id === 'string') return;
  if (type === 'assistant') {
    for (const block of arr(obj(json.message)?.content)) {
      if (!isObject(block)) continue;
      if (block.type === 'text' && str(block.text) !== undefined) io.emit({ kind: 'text', text: str(block.text)! });
      else if (block.type === 'thinking' && str(block.thinking) !== undefined) io.emit({ kind: 'thinking', text: str(block.thinking)! });
      else if (block.type === 'tool_use') {
        const name = str(block.name) ?? 'tool';
        io.emit({ kind: 'tool_start', name, input: snippet(block.input), ...(str(block.id) !== undefined ? { callId: str(block.id)! } : {}) });
        if (name === 'TodoWrite') {
          const steps = arr(obj(block.input)?.todos).map((todo) => (isObject(todo) ? (str(todo.content) ?? '') : '')).filter(Boolean);
          if (steps.length > 0) io.emit({ kind: 'plan', steps });
        }
      }
    }
    return;
  }
  if (type === 'user') {
    for (const block of arr(obj(json.message)?.content)) {
      if (!isObject(block) || block.type !== 'tool_result') continue;
      io.emit({
        kind: 'tool_end',
        output: snippet(contentText(block.content)),
        ...(block.is_error === true ? { isError: true } : {}),
        ...(str(block.tool_use_id) !== undefined ? { callId: str(block.tool_use_id)! } : {}),
      });
    }
    return;
  }
  if (type === 'result') {
    const sessionId = str(json.session_id);
    if (sessionId !== undefined && sessionId !== '') io.emit({ kind: 'session', sessionId });
    const usage = obj(json.usage);
    const inputTokens = usage === undefined ? undefined : sumTokens(usage.input_tokens, usage.cache_read_input_tokens, usage.cache_creation_input_tokens);
    const outputTokens = num(usage?.output_tokens);
    const costUsd = num(json.total_cost_usd);
    if (inputTokens !== undefined || outputTokens !== undefined || costUsd !== undefined) {
      io.emit({
        kind: 'usage',
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(costUsd !== undefined ? { costUsd } : {}),
      });
    }
    const isError = json.is_error === true || (str(json.subtype) !== undefined && json.subtype !== 'success');
    const errors = arr(json.errors).map((item) => (typeof item === 'string' ? item : '')).filter(Boolean);
    const text = str(json.result) ?? (errors.length > 0 ? errors.join('; ') : '');
    io.emit({ kind: 'final', text, ...(isError ? { isError: true } : {}) });
  }
}

function sumTokens(...values: unknown[]): number | undefined {
  const numbers = values.map(num).filter((value): value is number => value !== undefined);
  return numbers.length > 0 ? numbers.reduce((a, b) => a + b, 0) : undefined;
}
