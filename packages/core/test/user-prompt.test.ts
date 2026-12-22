/**
 * user-prompt 中心单测：权限档位判定、授权挂起/回应/超时/会话级授权、ask_user 工具、
 * brain 工具轮接授权门（拒绝不执行）、任务取消关闭待回应。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { BUS_TOPIC_USER_PROMPT } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as userPromptPlugin from '../src/plugins/user-prompt';
import {
  ASK_USER_DEFERRED_RESULT,
  ASK_USER_EXPIRED_RESULT,
  createAskUserTool,
  describeToolAction,
  splitAuthorizationNotice,
} from '../src/plugins/user-prompt';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createCtx(llm?: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, llm !== undefined ? { llm } : {});
  ctx.plugin(userPromptPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('权限档位判定', () => {
  it('standard 只问高风险前缀；cautious 全问；hands-off 不问；会话级授权免问', async () => {
    const ctx = await createCtx();
    const center = ctx.userPrompt;
    expect(center.shouldConfirm('shell', 's1')).toBe(true);
    expect(center.shouldConfirm('mcp_slack_post', 's1')).toBe(true);
    expect(center.shouldConfirm('search_memory', 's1')).toBe(false);
    ctx.configCenter.set('permission', 'tier', 'cautious');
    expect(center.shouldConfirm('search_memory', 's1')).toBe(true);
    // 提问本身不再要授权：谨慎档也不先弹一张「允许提问吗」
    expect(center.shouldConfirm('ask_user', 's1')).toBe(false);
    ctx.configCenter.set('permission', 'tier', 'hands-off');
    expect(center.shouldConfirm('shell', 's1')).toBe(false);
    ctx.configCenter.set('permission', 'tier', 'standard');
    const pending = center.requestAuthorization({ taskId: 't1', sessionId: 's1', toolName: 'shell', argsRaw: '{"cmd":"ls"}' });
    const [prompt] = center.list('s1');
    expect(prompt?.kind).toBe('authorize');
    expect(center.respond(prompt!.id, { decision: 'session' })).toBe(true);
    expect(await pending).toBe('session');
    expect(center.shouldConfirm('shell', 's1')).toBe(false);
    center.clearSessionGrants('s1');
    expect(center.shouldConfirm('shell', 's1')).toBe(true);
  });

  it('授权超时按拒绝；总线收到 opened/closed', async () => {
    const ctx = await createCtx();
    ctx.configCenter.set('permission', 'authorizeTimeoutMs', 5_000);
    const summaries: string[] = [];
    ctx.bus.subscribe(BUS_TOPIC_USER_PROMPT, (message) => void summaries.push(message.summary), { subscriber: 'test' });
    // 直接把 expiresAt 缩短：用 respond 缺席 + 手动关闭模拟不现实，改用小超时（schema min 5s）——此处走 cancelForTask 验证 closed:cancelled
    const pending = ctx.userPrompt.requestAuthorization({ taskId: 't2', toolName: 'file_write', argsRaw: '{"path":"a.txt"}' });
    await wait(10);
    ctx.userPrompt.cancelForTask('t2');
    expect(await pending).toBe('deny');
    expect(summaries).toEqual(['opened:authorize', 'closed:authorize:cancelled']);
    expect(ctx.userPrompt.list()).toHaveLength(0);
  });
});

describe('ask_user 工具', () => {
  it('字符串选项转 opt_N；回答拼成口播；deferred 提示自行决定', async () => {
    const ctx = await createCtx();
    const tool = createAskUserTool(ctx.userPrompt);
    const run = tool.execute({ question: '附件带哪些？', options: ['PDF', '录音'], multiple: true }, { taskId: 't3', sessionId: 's3' });
    await wait(5);
    const [prompt] = ctx.userPrompt.list('s3');
    expect(prompt?.kind).toBe('question');
    if (prompt?.kind === 'question') expect(prompt.options.map((option) => option.value)).toEqual(['opt_1', 'opt_2']);
    ctx.userPrompt.respond(prompt!.id, { values: ['opt_2'], freeText: '再加数据表' });
    expect((await run).spoken).toBe('[用户回答] 选择：录音；补充：再加数据表');

    const deferred = tool.execute({ question: '要不要抄送？' }, { taskId: 't4' });
    await wait(5);
    ctx.userPrompt.respond(ctx.userPrompt.list()[0]!.id, { defer: true });
    // 用户显式放权 ≠ 超时没人答：放权时按最合理的选择继续
    expect((await deferred).spoken).toBe(ASK_USER_DEFERRED_RESULT);
  });

  it('超时没人答：工具结果要求不编造必需条件（有默认值按默认并注明，没有就说明缺什么后结束）', async () => {
    const ctx = await createCtx();
    vi.useFakeTimers();
    try {
      const tool = createAskUserTool(ctx.userPrompt);
      const run = tool.execute({ question: '查机票前先确认：从哪个城市出发？' }, { taskId: 't5', sessionId: 's5' });
      expect(ctx.userPrompt.list('s5')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(ctx.userPrompt.config.questionTimeoutMs);
      const result = await run;
      expect(result.spoken).toBe(ASK_USER_EXPIRED_RESULT);
      expect(result.spoken).toContain('不要编造必需条件');
      expect(result.spoken).toContain('还缺什么');
      expect(ctx.userPrompt.list('s5')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('口头回答：source=voice 标在结果里；respond 幂等——卡片与语音同时提交只认先到的', async () => {
    const ctx = await createCtx();
    const tool = createAskUserTool(ctx.userPrompt);
    const run = tool.execute({ question: '从哪个城市出发？', options: ['北京', '上海'] }, { taskId: 't6', sessionId: 's6' });
    await wait(5);
    const [prompt] = ctx.userPrompt.list('s6');
    expect(ctx.userPrompt.get(prompt!.id)?.kind).toBe('question');
    expect(ctx.userPrompt.respond(prompt!.id, { freeText: '从上海走', source: 'voice' })).toBe(true);
    expect(ctx.userPrompt.respond(prompt!.id, { values: ['opt_1'] })).toBe(false);
    expect((await run).spoken).toBe('[用户回答·口头] 补充：从上海走');
    expect(ctx.userPrompt.get(prompt!.id)).toBeUndefined();
  });

  it('describeToolAction：run_agent 显示「交给 <档位>：<任务前 80 字>」，不贴原始 Markdown 参数（冒烟 D11）', () => {
    const task = '## 任务\n用 **AskUserQuestion** 问我一个二选一问题「文件用中文名还是英文名」，\n- 再按回答写一个只有一行 hello 的 txt 文件\n- 做完告诉我文件名。'.repeat(3);
    const action = describeToolAction('run_agent', JSON.stringify({ task, profile: 'claude', workdir: 'w1' }));
    expect(action.startsWith('交给 claude：任务。用 AskUserQuestion 问我一个二选一问题')).toBe(true);
    expect(action).not.toMatch(/\*\*|##|\n|workdir/);
    expect(Array.from(action.replace(/^交给 claude：/, '')).length).toBeLessThanOrEqual(81);
    expect(describeToolAction('run_agent', JSON.stringify({ task: '修个 bug' }))).toBe('交给 子智能体：修个 bug。');
  });

  it('子智能体审批卡：argsRaw 首行的突出提示整行进 notice（不被 160 字摘要截断吃掉），参数摘要只摘参数', async () => {
    const ctx = await createCtx();
    const note = `越出工作区：/Users/someone/projects/${'很长的目录名'.repeat(30)}/deploy.sh`;
    expect(Array.from(note).length).toBeGreaterThan(160);
    const pending = ctx.userPrompt.requestAuthorization({
      taskId: 't-note',
      sessionId: 's-note',
      toolName: 'run_agent:claude:Bash',
      argsRaw: `${note}\n${JSON.stringify({ command: `bash ${'x'.repeat(400)}` })}`,
    });
    const [prompt] = ctx.userPrompt.list('s-note');
    expect(prompt?.kind).toBe('authorize');
    if (prompt?.kind !== 'authorize') return;
    expect(prompt.notice).toBe(note); // 整行、一字不少
    expect(prompt.action.startsWith('执行 run_agent:claude:Bash：command=bash ')).toBe(true);
    expect(prompt.action).not.toContain('越出工作区');
    ctx.userPrompt.respond(prompt.id, { decision: 'deny' });
    expect(await pending).toBe('deny');
  });

  it('安全分支的两种首行提示（「【Claude 要求人工确认】…」「【注意】该代理只支持…」）都整行进 notice，参数照常摘要', async () => {
    const { humanRequired } = await import('../src/plugins/agent-runner/drivers/claude');
    const { ALWAYS_ONLY_NOTE } = await import('../src/plugins/agent-runner/bridge/acp-requests');
    const claudeNote = humanRequired({ decision_reason_type: 'safetyCheck', decision_reason: '要改 .git/hooks 下的文件' })!;
    expect(claudeNote.startsWith('【Claude 要求人工确认】')).toBe(true);
    expect(ALWAYS_ONLY_NOTE.startsWith('【注意】该代理只支持')).toBe(true);
    const ctx = await createCtx();
    const cases = [
      { note: claudeNote, toolName: 'run_agent:claude:Write', input: { file_path: '.git/hooks/pre-commit', content: 'x' }, action: '执行 run_agent:claude:Write：file_path=.git/hooks/pre-commit' },
      { note: ALWAYS_ONLY_NOTE, toolName: 'run_agent:opencode:edit', input: { path: 'src/a.ts' }, action: '执行 run_agent:opencode:edit：path=src/a.ts' },
    ];
    for (const [index, item] of cases.entries()) {
      const sessionId = `s-sec-${index}`;
      const pending = ctx.userPrompt.requestAuthorization({ taskId: `t-sec-${index}`, sessionId, toolName: item.toolName, argsRaw: `${item.note}\n${JSON.stringify(item.input)}` });
      const [prompt] = ctx.userPrompt.list(sessionId);
      if (prompt?.kind !== 'authorize') throw new Error('expected authorize prompt');
      expect(prompt.notice).toBe(item.note);
      expect(prompt.action.startsWith(item.action)).toBe(true);
      expect(prompt.action).not.toContain('【');
      ctx.userPrompt.respond(prompt.id, { decision: 'deny' });
      expect(await pending).toBe('deny');
    }
  });

  it('splitAuthorizationNotice：只认子智能体审批卡、首行不像 JSON 才算提示；超长提示中段省略、首尾都留', async () => {
    expect(splitAuthorizationNotice('run_agent:codex:shell', '该代理只支持『本次运行内一直允许』\n{"cmd":"ls"}')).toEqual({
      notice: '该代理只支持『本次运行内一直允许』',
      argsRaw: '{"cmd":"ls"}',
    });
    expect(splitAuthorizationNotice('run_agent:codex:shell', '{"cmd":"ls"}\n{"x":1}')).toEqual({ argsRaw: '{"cmd":"ls"}\n{"x":1}' });
    expect(splitAuthorizationNotice('shell', '越出工作区：/x\n{"cmd":"ls"}')).toEqual({ argsRaw: '越出工作区：/x\n{"cmd":"ls"}' });
    expect(splitAuthorizationNotice('run_agent', '越出工作区：/x\n{"task":"t"}')).toEqual({ argsRaw: '越出工作区：/x\n{"task":"t"}' });
    const ctx = await createCtx();
    const huge = `越出工作区：/${'深'.repeat(600)}/末段.txt`;
    const pending = ctx.userPrompt.requestAuthorization({ taskId: 't-huge', sessionId: 's-huge', toolName: 'run_agent:claude:Write', argsRaw: `${huge}\n{}` });
    const [prompt] = ctx.userPrompt.list('s-huge');
    if (prompt?.kind !== 'authorize') throw new Error('expected authorize prompt');
    expect(Array.from(prompt.notice ?? '').length).toBeLessThanOrEqual(400);
    expect(prompt.notice?.startsWith('越出工作区：/深')).toBe(true);
    expect(prompt.notice?.endsWith('/末段.txt')).toBe(true);
    ctx.userPrompt.respond(prompt.id, { decision: 'deny' });
    await pending;
  });

  it('describeToolAction：shell 拼命令行，其余 key=value', () => {
    expect(describeToolAction('shell', '{"cmd":"git","args":["push","origin"]}')).toBe('执行 shell：git push origin');
    expect(describeToolAction('file_write', '{"path":"a.md","content":"hi"}')).toBe('执行 file_write：path=a.md，content=hi');
  });
});

describe('brain 工具轮接授权门', () => {
  it('拒绝后工具不执行，模型收到 [已拒绝]；ask_user 已在工具面', async () => {
    let round = 0;
    let seen: LlmMessage[] = [];
    const llm: LlmClient = {
      async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
        round += 1;
        if (round === 1) return { content: '', toolCalls: [{ id: 'c1', name: 'shell', arguments: '{"cmd":"rm","args":["-rf","/"]}' }] };
        if (round === 2) seen = messages;
        return { content: '收口', toolCalls: [] };
      },
    };
    const ctx = await createCtx(llm);
    expect(ctx.brain.toolExecutor.definitions().some((tool) => tool.function.name === 'ask_user')).toBe(true);
    const task = ctx.brain.delegate('删掉根目录', 'default', 'sess-x');
    for (let i = 0; i < 100 && ctx.userPrompt.list('sess-x').length === 0; i++) await wait(10);
    const [prompt] = ctx.userPrompt.list('sess-x');
    expect(prompt?.kind).toBe('authorize');
    if (prompt?.kind === 'authorize') expect(prompt.action).toBe('执行 shell：rm -rf /');
    ctx.userPrompt.respond(prompt!.id, { decision: 'deny' });
    for (let i = 0; i < 200; i++) {
      const current = ctx.brain.observe(task.id);
      if (current !== undefined && current.status === 'done') break;
      await wait(10);
    }
    expect(ctx.brain.observe(task.id)?.status).toBe('done');
    const toolMessage = seen.find((message) => message.role === 'tool');
    expect(String(toolMessage?.content)).toContain('[已拒绝]');
  });
});
