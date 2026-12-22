/**
 * BrainToolExecutor 单测：ReAct 工具执行接到执行器上（§9.5）——
 * shell 口播结论 ≤2048B 截断 + 大结果落工件（memory_l2 kind='artifact'）、
 * 未知工具兜底回填、工具定义随 chat 暴露给 LLM。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { TOOL_RESULT_MAX_BYTES, type ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const NODE_BIN = process.execPath;

const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** 第一轮发 shell + 未知工具调用，第二轮收口 —— 捕获第二轮看到的消息与工具定义。 */
class ToolCallingLlm implements LlmClient {
  round = 0;
  seenMessages: LlmMessage[] = [];
  seenTools: ToolDefinition[] = [];

  async chat(messages: LlmMessage[], tools?: ToolDefinition[]): Promise<LlmChatResponse> {
    this.round += 1;
    if (this.round === 1) {
      this.seenTools = tools ?? [];
      return {
        content: '',
        toolCalls: [
          {
            id: 'call_shell',
            name: 'shell',
            arguments: JSON.stringify({
              cmd: NODE_BIN,
              args: ['-e', "process.stdout.write('X'.repeat(5000))"],
            }),
          },
          { id: 'call_unknown', name: 'no_such_tool', arguments: '{}' },
        ],
      };
    }
    // 只记第二轮（ReAct 收口）；任务收尾的 distillMemory 还会再调一次 chat，不覆盖
    if (this.round === 2) this.seenMessages = messages;
    return { content: '一句话结论', toolCalls: [] };
  }
}

async function waitForDone(ctx: Context, taskId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const task = ctx.brain.observe(taskId);
    // waiting_tool（v2 工具轮状态）也算"仍在跑"——否则轮询恰落在工具轮内会提前返回（偶发 flake）
    if (task && task.status !== 'pending' && task.status !== 'running' && task.status !== 'waiting_tool') return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('task did not finish in time');
}

describe('brain 工具执行（接执行器）', () => {
  it('shell 结果截断 ≤2048B、完整输出落工件与审计；未知工具兜底', async () => {
    const ctx = new Context();
    const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-brain-'));
    tmpRoots.push(workspacesRoot);
    const llm = new ToolCallingLlm();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(ExecutorService, { workspacesRoot });
    ctx.plugin(configCenterPlugin);
    ctx.plugin(memoryPlugin);
    ctx.plugin(brainPlugin, { llm });
    await ctx.start();
    contexts.push(ctx);

    const task = ctx.brain.delegate('跑个长输出命令');
    await waitForDone(ctx, task.id);
    expect(ctx.brain.observe(task.id)?.status).toBe('done');

    // 工具定义随 chat 暴露给 LLM（shell + run_agent）
    const toolNames = llm.seenTools.map((tool) => tool.function.name);
    expect(toolNames).toContain('shell');
    expect(toolNames).toContain('run_agent');

    // shell 回填：口播结论 ≤2048B（截断标记），并带工件引用
    const shellReply = llm.seenMessages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_shell',
    );
    expect(shellReply).toBeDefined();
    const spokenPart = shellReply!.content.split('\n[工件] ')[0] ?? '';
    expect(Buffer.byteLength(spokenPart, 'utf8')).toBeLessThanOrEqual(TOOL_RESULT_MAX_BYTES);
    expect(spokenPart).toContain('…(截断)');
    const artifactId = shellReply!.content.split('\n[工件] ')[1];
    expect(artifactId).toMatch(/^mem_/);

    // 完整输出落 memory_l2 工件（kind='artifact'）
    const artifactRow = ctx.sqlite.db
      .prepare('SELECT kind, task_id, body FROM memory_l2 WHERE id = ?')
      .get(artifactId) as { kind: string; task_id: string; body: string };
    expect(artifactRow.kind).toBe('artifact');
    expect(artifactRow.task_id).toBe(task.id);
    expect(artifactRow.body).toContain('XXXX');

    // 完整执行也进 executor_runs 审计
    expect(ctx.executor.listRuns(task.id).length).toBeGreaterThan(0);

    // 未知工具兜底消息（保持 ReAct 循环不断）
    const unknownReply = llm.seenMessages.find(
      (message) => message.role === 'tool' && message.tool_call_id === 'call_unknown',
    );
    expect(unknownReply?.content).toContain('[未知工具] no_such_tool');

    // assistant 消息回带 tool_calls（OpenAI 协议形状）
    const assistantMessage = llm.seenMessages.find((message) => message.role === 'assistant');
    expect(assistantMessage?.tool_calls?.map((call) => call.function.name)).toEqual([
      'shell',
      'no_such_tool',
    ]);
  });
});
