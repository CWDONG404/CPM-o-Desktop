/**
 * run_agent 接进 brain ReAct 的真链路：工具结果给模型 ≤8KB（不再是 2048B）、子智能体进度进父任务中间消息
 * （kind=subagent，带 tool.runId 指向这次运行）、运行身份记下委派回合与 tool_call id（origin）、
 * 内容块自动登记用的是完整输出（不是被截断的结论）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { TOOL_RESULT_MAX_BYTES } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as agentRunnerPlugin from '../src/plugins/agent-runner';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient, LlmMessage } from '../src/plugins/brain';

const FIXTURE = path.resolve(__dirname, 'fixtures/fake-headless-cli.mjs');
const contexts: Context[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function waitForDone(ctx: Context, taskId: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const task = ctx.brain.observe(taskId);
    if (task && !['pending', 'running', 'waiting_tool'].includes(task.status)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('task did not finish in time');
}

describe('run_agent ↔ brain', () => {
  it('结果 ≤8KB 回给模型、进度 kind=subagent 进父任务消息、内容块登记完整输出', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-brain-agent-'));
    roots.push(root);
    const bin = path.join(root, 'fake-codex');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`, { mode: 0o755 });
    let round = 0;
    let toolReply: LlmMessage | undefined;
    const llm: LlmClient = {
      chat: async (messages) => {
        round += 1;
        if (round === 1) {
          return { content: '', toolCalls: [{ id: 'call_agent', name: 'run_agent', arguments: JSON.stringify({ task: '写一篇长文', profile: 'codex', workdir: 'essay' }) }] };
        }
        toolReply ??= messages.find((message) => message.role === 'tool' && message.tool_call_id === 'call_agent');
        return { content: '长文写好了。', toolCalls: [] };
      },
    };
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(ContentBlockStore);
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot: path.join(root, 'ws') });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(agentRunnerPlugin);
    ctx.plugin(brainPlugin, { llm });
    await ctx.start();
    contexts.push(ctx);
    ctx.configCenter.set('agent-runner', 'profiles', { codex: { enabled: true, mode: 'headless', binPath: bin, env: { FAKE_SCENARIO: 'long-output' } } });

    const task = ctx.brain.delegate('派个子 Agent 写长文');
    await waitForDone(ctx, task.id);
    expect(ctx.brain.observe(task.id)?.status).toBe('done');

    const content = toolReply?.content ?? '';
    const spoken = content.split('\n[工件] ')[0] ?? '';
    expect(Buffer.byteLength(spoken, 'utf8')).toBeGreaterThan(TOOL_RESULT_MAX_BYTES);
    expect(Buffer.byteLength(spoken, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(spoken).toContain('[子智能体 codex（Codex）');
    expect(spoken).toContain('workdir：essay');
    expect(spoken).toContain('结尾结论');

    const messages = ctx.brain.messages(task.id) ?? [];
    const kinds = messages.map((message) => `${message.kind}:${message.content}`);
    expect(kinds.some((line) => line.startsWith('subagent:[子 Agent codex] 开始'))).toBe(true);

    // 子智能体进度消息带 tool.runId（界面据此折进子行）；运行身份记下第几轮、哪次 tool_call（与 tool_call 消息对得上）
    const run = ctx.agentRunner.listRuns({ taskId: task.id }).recent[0];
    expect(run).toBeDefined();
    expect(run!.runId).toMatch(/^ar_[0-9a-f]{8}$/);
    const toolCall = messages.find((message) => message.kind === 'tool_call' && message.tool?.callId === 'call_agent');
    expect(toolCall).toBeDefined();
    expect(run!.origin).toEqual({ iteration: toolCall!.iteration, toolCallId: 'call_agent' });
    expect(run!.taskRequest).toBe('派个子 Agent 写长文');
    const subagentMessages = messages.filter((message) => message.kind === 'subagent');
    expect(subagentMessages.length).toBeGreaterThan(0);
    for (const message of subagentMessages) expect(message.tool).toEqual({ name: 'run_agent', runId: run!.runId });
    // 落库的消息同样带 tool（回放 / 任务页拉历史时也能折）
    expect(ctx.brain.messages(task.id, 0)?.find((message) => message.kind === 'subagent')?.tool?.runId).toBe(run!.runId);

    const blocks = ctx.contentBlocks.listByTask(task.id);
    expect(blocks.length).toBeGreaterThan(0);
    const body = (blocks[0]?.block as { body?: string } | undefined)?.body ?? '';
    expect(body.length).toBeGreaterThan(9_000); // 完整产出，不是截断后的结论
    expect(body).toContain('结尾结论');
  });
});
