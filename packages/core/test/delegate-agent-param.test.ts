/**
 * coding 前台实验：delegate_task 的可选 agent 参数（coding-agent.delegateAgentParam，默认开）。
 * 工具定义只在给了可选值时加 agent（enum = 档位名）；参数解析认 agent、查询形态不带它。
 */
import { describe, expect, it } from 'vitest';
import { parseDelegateArgs, withDelegateAgentParam } from '../src/plugins/interaction-bridge/index';
import type { ToolDefinition } from '@cpmo/protocol';

const delegate: ToolDefinition = {
  type: 'function',
  function: {
    name: 'delegate_task',
    description: 'x',
    parameters: { type: 'object', properties: { message: { type: 'string', description: 'm' } }, required: [], additionalProperties: false },
  },
};

describe('delegate_task 的 agent 参数', () => {
  it('没有可选值（开关关着 / 非 coding 前台）或不是 delegate_task：原样返回', () => {
    expect(withDelegateAgentParam(delegate, undefined, 'zh-CN')).toBe(delegate);
    expect(withDelegateAgentParam(delegate, [], 'zh-CN')).toBe(delegate);
    const other = { ...delegate, function: { ...delegate.function, name: 'web_search' } };
    expect(withDelegateAgentParam(other, [{ name: 'codex', label: 'Codex' }], 'zh-CN')).toBe(other);
  });

  it('有可选值：加可选的 agent（enum = 档位名，描述列出名字对照），message 与 required 不动', () => {
    const tool = withDelegateAgentParam(delegate, [{ name: 'claude', label: 'Claude Code' }, { name: 'codex', label: 'Codex' }], 'zh-CN');
    const parameters = tool.function.parameters as { properties: Record<string, { enum?: string[]; description?: string }>; required: string[]; additionalProperties: boolean };
    expect(parameters.properties.message).toEqual({ type: 'string', description: 'm' });
    expect(parameters.properties.agent?.enum).toEqual(['claude', 'codex']);
    expect(parameters.properties.agent?.description).toContain('codex=Codex');
    expect(parameters.required).toEqual([]);
    expect(parameters.additionalProperties).toBe(false);
    // 不改原定义
    expect((delegate.function.parameters as { properties: Record<string, unknown> }).properties.agent).toBeUndefined();
    const en = withDelegateAgentParam(delegate, [{ name: 'codex', label: 'Codex' }], 'en');
    expect((en.function.parameters as { properties: { agent: { description: string } } }).properties.agent.description).toMatch(/^Which coding agent/);
  });

  it('解析：带 message 时认 agent（去空白、空串不算）；查询形态不带 agent', () => {
    expect(parseDelegateArgs(JSON.stringify({ message: '分析提速', agent: ' codex ' }))).toEqual({ message: '分析提速', agent: 'codex' });
    expect(parseDelegateArgs(JSON.stringify({ message: '分析提速', agent: '' }))).toEqual({ message: '分析提速' });
    expect(parseDelegateArgs(JSON.stringify({ message: '分析提速', agent: 3 }))).toEqual({ message: '分析提速' });
    expect(parseDelegateArgs(JSON.stringify({ agent: 'codex' }))).toEqual({ message: '', query: true });
  });
});
