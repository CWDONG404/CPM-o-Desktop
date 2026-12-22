/**
 * 运行日志 → 过程时间线（coding-agent/run-timeline.ts）：ACP session/update 还原成逐条的说话 / 思考 / 工具 / 计划。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseRunTimeline, RunTimelineReader } from '../src/plugins/coding-agent/run-timeline';

const update = (u: Record<string, unknown>): string => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: u } });
const stdin = (method: string): string => JSON.stringify({ _cpm: 'stdin', at: 0, line: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) });

const LOG = [
  JSON.stringify({ _cpm: 'meta', profile: 'codex' }),
  stdin('session/load'),
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '上一轮回放的话' } }),
  stdin('session/prompt'),
  update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '**想一下**' } }),
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先' } }),
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '看一下分支。' } }),
  update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'exec_command', kind: 'execute', title: 'git branch', status: 'in_progress', rawInput: { command: 'git branch' } }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', _meta: { terminal_output_delta: { data: '* main\n' }, terminal_exit: { exit_code: 0 } } }),
  update({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'bash', kind: 'other', status: 'in_progress', rawInput: { command: 'false' } }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed', _meta: { terminal_exit: { exit_code: 1 } } }),
  update({ sessionUpdate: 'tool_call', toolCallId: 'c3', _meta: { claudeCode: { toolName: 'Edit' } }, kind: 'edit', title: 'Edit a.ts', status: 'pending', rawInput: {} }),
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'c3', rawInput: { file_path: '/repo/a.ts' }, status: 'completed', content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'a\nb', newText: 'a\nb\nc' }] }),
  update({ sessionUpdate: 'plan', entries: [{ content: '查分支', status: 'completed' }, { content: '汇报', status: 'in_progress' }] }),
  update({ sessionUpdate: 'plan', entries: [{ content: '查分支', status: 'completed' }, { content: '汇报', status: 'completed' }] }),
  update({ sessionUpdate: 'usage_update', used: 1 }),
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '一共 1 个分支。' } }),
].join('\n');

describe('parseRunTimeline', () => {
  it('只记 session/prompt 之后的；正文片段合并；工具按 id 合并输出 / 退出码 / diff；计划原地更新', () => {
    const { items, truncated } = parseRunTimeline(LOG);
    expect(truncated).toBe(false);
    expect(items.map((item) => item.kind)).toEqual(['thought', 'message', 'tool', 'tool', 'tool', 'plan', 'message']);
    expect(items[1]).toMatchObject({ text: '我先看一下分支。' });
    expect(items[2]).toMatchObject({ tool: 'exec_command', toolKind: 'execute', input: 'git branch', status: 'done', output: '* main\n', exitCode: 0 });
    // dsh 报 kind=other、名字 bash：按名字认成命令；退出码非 0 → 失败
    expect(items[3]).toMatchObject({ toolKind: 'execute', status: 'failed', exitCode: 1 });
    expect(items[4]).toMatchObject({ tool: 'Edit', toolKind: 'edit', input: '/repo/a.ts', diff: { path: '/repo/a.ts', added: 3, removed: 2 } });
    expect(items[5]).toMatchObject({ kind: 'plan', entries: [{ text: '查分支', status: 'completed' }, { text: '汇报', status: 'completed' }] });
  });
});

describe('RunTimelineReader', () => {
  it('增量读：追加的部分接着解析（半行等下一次）；文件变小从头再来', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-tl-'));
    const file = path.join(dir, 'ar_1.jsonl');
    const lines = LOG.split('\n');
    fs.writeFileSync(file, `${lines.slice(0, 8).join('\n')}\n${lines[8]!.slice(0, 20)}`);
    const reader = new RunTimelineReader();
    expect(reader.read(file).items.map((item) => item.kind)).toEqual(['thought', 'message', 'tool']);
    expect(reader.read(file).items[2]).toMatchObject({ status: 'running' });
    fs.appendFileSync(file, `${lines[8]!.slice(20)}\n${lines.slice(9).join('\n')}\n`);
    const full = reader.read(file).items;
    expect(full.map((item) => item.kind)).toEqual(['thought', 'message', 'tool', 'tool', 'tool', 'plan', 'message']);
    expect(full[2]).toMatchObject({ status: 'done', output: '* main\n' });
    fs.writeFileSync(file, `${stdin('session/prompt')}\n${update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '新的' } })}\n`);
    expect(reader.read(file).items).toEqual([{ kind: 'message', id: 'm1', text: '新的' }]);
    expect(reader.read(path.join(dir, 'missing.jsonl')).items).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
