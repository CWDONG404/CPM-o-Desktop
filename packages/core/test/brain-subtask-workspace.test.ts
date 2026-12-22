/**
 * 子任务工作区（审查第三批 P1）：子任务在父任务工作区下的 subtasks/<childId>/ 里工作——
 * - 子任务 file_write 的文件落在父任务工作区里，父任务的 file_read 直接读到；子任务结果带产物相对路径；
 * - 并行子任务各占一个目录：同名文件互不覆盖；
 * - 执行器设别名失败（越界 / 符号链接等）：回落到子任务自己的工作区、打 warn，任务照常完成；
 * - 按 session_id 续接 run_agent：workdir 换成会话首次运行的目录（子任务里开的会话由父任务续接、顶层任务被自动分到别的目录），
 *   cwd 与首次一致；别的任务开的会话（不在本任务工作区里）照模型给的参数办。
 * 全部桩 LLM；执行器用真实 ExecutorService 的 aliasWorkspace（安全分支 fb5cf4a 合入：逐段 lstat、拒符号链接）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { ToolDefinition } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import { SUBTASK_SYSTEM_PROMPT, type LlmChatResponse, type LlmClient, type LlmMessage, type LlmToolCall } from '../src/plugins/brain';
import type { BrainToolContext } from '../src/plugins/brain/tools';

/** 用的就是真实执行器的工作区别名（不再有测试替身）。 */
const Executor = ExecutorService;

/** 设别名必失败的执行器（模拟路径上有符号链接被执行器拒绝）。 */
class RefusingExecutor extends ExecutorService {
  override aliasWorkspace(): void {
    throw new Error('工作区别名不能经过符号链接');
  }
}

const contexts: Context[] = [];
const roots: string[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    for (const task of ctx.brain?.list() ?? []) ctx.brain.cancel(task.id, { sessionClosed: true });
    await ctx.stop();
  }
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(cond: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(5);
  }
}
const terminal = (status: string | undefined): boolean => status === 'done' || status === 'failed' || status === 'cancelled';

type Handler = (messages: LlmMessage[]) => LlmChatResponse;
/** 按 system 段分流：子任务请求走 child，其余走 parent。 */
function routedLlm(parent: Handler, child: Handler): LlmClient {
  return {
    async chat(messages: LlmMessage[], _tools?: ToolDefinition[]) {
      return messages[0]?.content === SUBTASK_SYSTEM_PROMPT ? child(messages) : parent(messages);
    },
  };
}
const call = (id: string, name: string, args: Record<string, unknown>): LlmToolCall => ({ id, name, arguments: JSON.stringify(args) });
const toolResults = (messages: LlmMessage[]): LlmMessage[] => messages.filter((message) => message.role === 'tool');

async function createCtx(llm: LlmClient, executor: typeof ExecutorService = Executor): Promise<{ ctx: Context; root: string; warnings: string[] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-subws-'));
  roots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(executor, { workspacesRoot: root });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  const warnings: string[] = [];
  const logger = ctx.logger as unknown as { warn?: (...args: unknown[]) => void } | undefined;
  if (logger !== undefined) logger.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '));
  ctx.plugin(brainPlugin, { llm });
  await wait(0);
  contexts.push(ctx);
  return { ctx, root, warnings };
}

describe('子任务工作区在父任务工作区里', () => {
  it('执行器自带工作区别名（真实实现，不是测试替身）', () => {
    expect(typeof ExecutorService.prototype.aliasWorkspace).toBe('function');
    expect(typeof ExecutorService.prototype.unaliasWorkspace).toBe('function');
  });

  it('子任务写的文件落在父任务的 subtasks/<childId>/，结果带产物相对路径，父任务 file_read 直接读到', async () => {
    let artifactPath = '';
    const llm = routedLlm(
      (messages) => {
        const results = toolResults(messages);
        if (results.length === 0) return { content: '派一个子任务', toolCalls: [call('s1', 'run_subtask', { goal: '写一份调研报告' })] };
        if (results.length === 1) {
          artifactPath = /(subtasks\/task_[a-z0-9]+\/report\.md)/.exec(results[0]!.content)?.[1] ?? '';
          return { content: '', toolCalls: [call('r1', 'file_read', { path: artifactPath })] };
        }
        return { content: `报告里写着：${results[1]!.content}`, toolCalls: [] };
      },
      (messages) =>
        toolResults(messages).length === 0
          ? { content: '', toolCalls: [call('w1', 'file_write', { path: 'report.md', content: '结论：甲方案更省钱' })] }
          : { content: '报告写好了（report.md）。', toolCalls: [] },
    );
    const { ctx, root } = await createCtx(llm);
    const parent = ctx.brain.delegate('调研一下');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    const child = ctx.brain.list().find((task) => task.parentTaskId === parent.id)!;
    expect(artifactPath).toBe(`subtasks/${child.id}/report.md`);
    expect(fs.readFileSync(path.join(root, parent.id, 'subtasks', child.id, 'report.md'), 'utf8')).toBe('结论：甲方案更省钱');
    expect(fs.existsSync(path.join(root, child.id, 'report.md'))).toBe(false); // 不再落在子任务自己的工作区
    expect(ctx.brain.observe(parent.id)?.result).toContain('结论：甲方案更省钱');
  });

  it('并行子任务写同名文件互不覆盖（各占一个目录）；隐藏项与依赖目录不进产物清单', async () => {
    const results: string[] = [];
    const llm = routedLlm(
      (messages) => {
        const tools = toolResults(messages);
        if (tools.length === 0) {
          return { content: '', toolCalls: [call('s1', 'run_subtask', { goal: '甲：写 out.txt' }), call('s2', 'run_subtask', { goal: '乙：写 out.txt' })] };
        }
        results.push(...tools.map((message) => message.content));
        return { content: '都写好了', toolCalls: [] };
      },
      (messages) => {
        if (toolResults(messages).length > 0) return { content: '写好了', toolCalls: [] };
        const who = messages[1]!.content.startsWith('甲') ? '甲' : '乙';
        return {
          content: '',
          toolCalls: [
            call('w1', 'file_write', { path: 'out.txt', content: `${who}的内容` }),
            call('w2', 'file_write', { path: '.cache/tmp.bin', content: 'x' }),
            call('w3', 'file_write', { path: 'node_modules/pkg/index.js', content: 'x' }),
          ],
        };
      },
    );
    const { ctx, root } = await createCtx(llm);
    const parent = ctx.brain.delegate('两件事');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const children = ctx.brain.list().filter((task) => task.parentTaskId === parent.id);
    expect(children).toHaveLength(2);
    const contents = children.map((task) => fs.readFileSync(path.join(root, parent.id, 'subtasks', task.id, 'out.txt'), 'utf8')).sort();
    expect(contents).toEqual(['乙的内容', '甲的内容']);
    for (const task of children) {
      const result = results.find((text) => text.includes(task.id))!;
      expect(result).toContain(`产物（路径相对本任务工作区，file_read 可直接读）：subtasks/${task.id}/out.txt（共 1 个文件）`);
      expect(result).not.toContain('.cache');
      expect(result).not.toContain('node_modules');
    }
  });

  it('结果总长守 8KB：超长结论先截断，产物行完整留在末尾', async () => {
    let received = '';
    const llm = routedLlm(
      (messages) => {
        const results = toolResults(messages);
        if (results.length === 0) return { content: '', toolCalls: [call('s1', 'run_subtask', { goal: '写长文' })] };
        received = results[0]!.content;
        return { content: '收到', toolCalls: [] };
      },
      (messages) =>
        toolResults(messages).length === 0
          ? { content: '', toolCalls: [call('w1', 'file_write', { path: 'long.md', content: '正文' })] }
          : { content: `长结论：${'很长的内容'.repeat(2_000)}`, toolCalls: [] },
    );
    const { ctx } = await createCtx(llm);
    const parent = ctx.brain.delegate('写长文');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const child = ctx.brain.list().find((task) => task.parentTaskId === parent.id)!;
    expect(Buffer.byteLength(received, 'utf8')).toBeLessThanOrEqual(8_192);
    expect(received.startsWith('[子任务完成] 长结论：')).toBe(true);
    expect(received.endsWith(`subtasks/${child.id}/long.md（共 1 个文件）`)).toBe(true);
  });

  it('执行器拒绝设别名：回落到子任务自己的工作区并打 warn，任务照常完成、结果不带产物行', async () => {
    const llm = routedLlm(
      (messages) =>
        toolResults(messages).length === 0
          ? { content: '', toolCalls: [call('s1', 'run_subtask', { goal: '写个文件' })] }
          : { content: `收到：${toolResults(messages)[0]!.content}`, toolCalls: [] },
      (messages) =>
        toolResults(messages).length === 0
          ? { content: '', toolCalls: [call('w1', 'file_write', { path: 'a.txt', content: 'A' })] }
          : { content: '写好了', toolCalls: [] },
    );
    const { ctx, root, warnings } = await createCtx(llm, RefusingExecutor);
    const parent = ctx.brain.delegate('写文件');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    expect(ctx.brain.observe(parent.id)?.status).toBe('done');
    const child = ctx.brain.list().find((task) => task.parentTaskId === parent.id)!;
    expect(fs.readFileSync(path.join(root, child.id, 'a.txt'), 'utf8')).toBe('A');
    expect(ctx.brain.observe(parent.id)?.result).not.toContain('产物（');
    expect(warnings.some((line) => line.includes('subtask workspace alias failed'))).toBe(true);
  });
});

describe('按 session_id 续接 run_agent：cwd 与首次运行一致', () => {
  /** 假 run_agent：首次运行在 <工作区>/<workdir 或 agent-auto> 开会话并回报 agentSession；记下每次收到的参数。 */
  function fakeRunAgent(ctx: Context, seen: Array<{ taskId: string; args: Record<string, unknown> }>): void {
    let next = 0;
    ctx.brain.toolExecutor.register(
      {
        definition: { type: 'function', function: { name: 'run_agent', parameters: { type: 'object', properties: {} } } },
        async execute(args: Record<string, unknown>, context: BrainToolContext) {
          seen.push({ taskId: context.taskId, args });
          if (typeof args.resume_session_id === 'string') return { spoken: `续接了 ${args.resume_session_id}` };
          next += 1;
          const workspace = ctx.executor.workspaceDir(context.taskId);
          const workdirAbs = path.join(workspace, typeof args.workdir === 'string' ? args.workdir : `agent-auto${next}`);
          fs.mkdirSync(workdirAbs, { recursive: true });
          return { spoken: `session_id：cli-${next}`, agentSession: { sessionId: `cli-${next}`, workdirAbs } };
        },
      },
      'builtin',
    );
  }

  it('子任务里开的会话由父任务续接：workdir 自动换成 subtasks/<childId>/…', async () => {
    const seen: Array<{ taskId: string; args: Record<string, unknown> }> = [];
    const llm = routedLlm(
      (messages) => {
        const results = toolResults(messages);
        if (results.length === 0) return { content: '', toolCalls: [call('s1', 'run_subtask', { goal: '让子智能体先写个初稿' })] };
        if (results.length === 1) return { content: '', toolCalls: [call('ra', 'run_agent', { task: '接着改初稿', resume_session_id: 'cli-1' })] };
        return { content: '改好了', toolCalls: [] };
      },
      (messages) =>
        toolResults(messages).length === 0
          ? { content: '', toolCalls: [call('a1', 'run_agent', { task: '写初稿', workdir: 'draft' })] }
          : { content: '初稿写好了（session_id：cli-1）', toolCalls: [] },
    );
    const { ctx, root } = await createCtx(llm);
    fakeRunAgent(ctx, seen);
    const parent = ctx.brain.delegate('写一篇文章');
    await waitFor(() => terminal(ctx.brain.observe(parent.id)?.status));
    const child = ctx.brain.list().find((task) => task.parentTaskId === parent.id)!;
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ taskId: child.id, args: { workdir: 'draft' } });
    expect(seen[1]!.taskId).toBe(parent.id);
    expect(seen[1]!.args).toMatchObject({ resume_session_id: 'cli-1', workdir: `subtasks/${child.id}/draft` });
    // 换算出的目录就是首次运行的那个
    expect(path.join(root, parent.id, String(seen[1]!.args.workdir))).toBe(path.join(root, parent.id, 'subtasks', child.id, 'draft'));
  });

  it('顶层任务：首次被分到 agent-auto1，续接时模型没传 / 传错 workdir 也换回首次目录；没记录的会话照原参数', async () => {
    const seen: Array<{ taskId: string; args: Record<string, unknown> }> = [];
    let round = 0;
    const llm: LlmClient = {
      async chat() {
        round += 1;
        if (round === 1) return { content: '', toolCalls: [call('a1', 'run_agent', { task: '先做第一步' })] };
        if (round === 2) return { content: '', toolCalls: [call('a2', 'run_agent', { task: '接着做', resume_session_id: 'cli-1', workdir: 'elsewhere' })] };
        if (round === 3) return { content: '', toolCalls: [call('a3', 'run_agent', { task: '续一个不认识的会话', resume_session_id: 'cli-unknown' })] };
        return { content: '做完了', toolCalls: [] };
      },
    };
    const { ctx } = await createCtx(llm);
    fakeRunAgent(ctx, seen);
    const task = ctx.brain.delegate('分几步做');
    await waitFor(() => terminal(ctx.brain.observe(task.id)?.status));
    expect(seen.map((entry) => entry.args.workdir)).toEqual([undefined, 'agent-auto1', undefined]);
    expect(seen[2]!.args).toEqual({ task: '续一个不认识的会话', resume_session_id: 'cli-unknown' });
  });
});
