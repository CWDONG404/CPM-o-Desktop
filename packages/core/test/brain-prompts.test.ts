/**
 * 后台提示词结构锁（architecture §14.12 缓存前缀纪律 + 默认提示词内容纪律）：
 * - system 段只有 systemPrompt + 编排协议（+ 前台委派协议），跨任务逐字不变——时间戳/会话便签绝不进 system；
 * - 编排协议两种静态版本：run_subtask 可用 / 不可用（brain.subtaskEnabled 关闭），只随开关切换；
 * - 运行时上下文与便签挂在任务正文尾部，顺序 请求 → 便签 → 运行时上下文；
 * - 默认提示词不再出现已下线/写错的工具分工（serp_search、Tavily 摘要型、用 cron 取时间）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { SessionRuntimeContext } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient, LlmMessage } from '../src/plugins/brain';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function waitFor(cond: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function runtime(currentTimeIso: string): SessionRuntimeContext {
  return {
    sessionId: 'sess_prompt',
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    utcOffsetMinutes: 480,
    sessionStartedAt: '2026-10-01T00:00:00.000Z',
    currentTimeIso,
    enabledTools: [],
  };
}

async function createCtx(): Promise<{ ctx: Context; requests: LlmMessage[][] }> {
  const requests: LlmMessage[][] = [];
  // 首个任务带一次工具调用（结束后抽取会话便签），其余任务一轮直接出结论
  let round = 0;
  const llm: LlmClient = {
    async chat(messages) {
      requests.push(messages.map((message) => ({ ...message })));
      round += 1;
      if (round === 1) return { content: '', toolCalls: [{ id: 'c1', name: 'no_such_tool', arguments: '{}' }] };
      return { content: '北京明天晴。', toolCalls: [] };
    },
  };
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return { ctx, requests };
}

describe('后台提示词结构（缓存前缀纪律 §14.12）', () => {
  it('system 段跨任务逐字不变：不含运行时上下文/时间戳/便签；尾注顺序 请求 → 便签 → 运行时上下文', async () => {
    const { ctx, requests } = await createCtx();
    const first = ctx.brain.delegate('查北京天气', 'default', 'sess_prompt', 'tc_1', undefined, undefined, runtime('2026-10-01T08:00:00.000Z'));
    await waitFor(() => ctx.brain.observe(first.id)?.status === 'done');
    const second = ctx.brain.delegate('那上海呢', 'default', 'sess_prompt', 'tc_2', undefined, undefined, runtime('2026-10-01T08:05:00.000Z'));
    await waitFor(() => ctx.brain.observe(second.id)?.status === 'done');

    const systemOf = (messages: LlmMessage[]) => messages.find((message) => message.role === 'system')?.content ?? '';
    const firstSystem = systemOf(requests[0]!);
    const secondSystem = systemOf(requests.at(-1)!);
    expect(secondSystem).toBe(firstSystem);
    expect(firstSystem.startsWith(brainPlugin.DEFAULT_BRAIN_SYSTEM_PROMPT)).toBe(true);
    expect(firstSystem.endsWith(brainPlugin.BACKGROUND_DELEGATION_PROTOCOL)).toBe(true);
    // 顺序：自定义 systemPrompt → 编排协议（静态）→ 前台委派协议
    expect(firstSystem).toBe(
      brainPlugin.DEFAULT_BRAIN_SYSTEM_PROMPT + brainPlugin.BACKGROUND_ORCHESTRATION_PROTOCOL + brainPlugin.BACKGROUND_DELEGATION_PROTOCOL,
    );
    // 默认提示词只「指向」尾部的 [会话运行时上下文]，块本身（session_id=/current_time_iso=…）绝不进 system
    for (const volatile of ['current_time_iso', 'session_id=', 'utc_offset=', '2026-10-01T08', '[后台笔记]']) {
      expect(firstSystem).not.toContain(volatile);
    }

    // 第二个任务：同会话便签（首个任务抽出的工具结果要点）+ 运行时上下文都在正文尾部
    const body = requests.at(-1)!.find((message) => message.role === 'user')?.content ?? '';
    expect(body.startsWith('那上海呢\n\n')).toBe(true);
    const scratchAt = body.indexOf('[后台笔记]');
    const runtimeAt = body.indexOf('[会话运行时上下文]');
    expect(scratchAt).toBeGreaterThan(0);
    expect(runtimeAt).toBeGreaterThan(scratchAt);
    expect(body).toContain('current_time_iso=2026-10-01T08:05:00.000Z');
  });

  it('管理 API 任务（无前台调用）不带前台委派协议，也没有运行时上下文尾注；编排协议照带', async () => {
    const { ctx, requests } = await createCtx();
    const task = ctx.brain.delegate('对外接口任务');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done');
    const system = requests[0]!.find((message) => message.role === 'system')?.content ?? '';
    expect(system).toBe(brainPlugin.DEFAULT_BRAIN_SYSTEM_PROMPT + brainPlugin.BACKGROUND_ORCHESTRATION_PROTOCOL);
    expect(requests[0]!.find((message) => message.role === 'user')?.content).toBe('对外接口任务');
  });

  it('子任务关闭（brain.subtaskEnabled=false）：换用不提 run_subtask 的编排协议，跨任务同样逐字不变', async () => {
    const { ctx, requests } = await createCtx();
    ctx.configCenter.set('brain', 'subtaskEnabled', false);
    const first = ctx.brain.delegate('第一件');
    await waitFor(() => ctx.brain.observe(first.id)?.status === 'done');
    const second = ctx.brain.delegate('第二件');
    await waitFor(() => ctx.brain.observe(second.id)?.status === 'done');
    const systems = requests.map((messages) => messages.find((message) => message.role === 'system')?.content ?? '');
    expect(systems[0]).toBe(brainPlugin.DEFAULT_BRAIN_SYSTEM_PROMPT + brainPlugin.BACKGROUND_ORCHESTRATION_PROTOCOL_WITHOUT_SUBTASKS);
    expect(systems.at(-1)).toBe(systems[0]);
    expect(systems[0]).not.toContain('run_subtask');
  });

  it('composeTaskUserContent：空尾注不留多余空行', () => {
    expect(brainPlugin.composeTaskUserContent('只有请求', '', undefined)).toBe('只有请求');
    expect(brainPlugin.composeTaskUserContent('请求', '[后台笔记]\n要点', undefined)).toBe('请求\n\n[后台笔记]\n要点');
  });
});

describe('默认后台提示词内容', () => {
  const prompt = brainPlugin.DEFAULT_BRAIN_SYSTEM_PROMPT;

  it('修正过时/写错的工具分工：不再提 serp_search / Tavily 摘要型 / 用 cron 取当前时间', () => {
    expect(prompt).not.toContain('serp_search');
    expect(prompt).not.toContain('Tavily');
    expect(prompt).not.toMatch(/取当前时间[^。；\n]*cron_schedule/);
    expect(prompt).toContain('cron_schedule 只用来创建定时');
    expect(prompt).toContain('[会话运行时上下文]');
  });

  it('澄清策略（冒烟收窄）：只读查询先按默认值查并注明假设；只有关键参数没有合理默认值或花钱 / 对外发消息 / 删改数据才问；缺失项合成一问、给 2–4 个选项', () => {
    expect(prompt).toContain('只读查询（查天气、航班、资料、价格之类）一律先按默认值查');
    expect(prompt).toContain('在结论里注明假设并邀请纠正');
    expect(prompt).toContain('只有关键参数完全没有合理默认值，或者要花钱、对外发消息、删改数据时，才用 ask_user');
    expect(prompt).toContain('相关的缺失项合成一个问题一起问');
    expect(prompt).toContain('有典型选项时给 2–4 个');
    expect(prompt).toContain('绝不编造必需条件');
    // 旧口径「猜错又会让结果出错」太宽（只读查询也会去问），已去掉
    expect(prompt).not.toContain('猜错又会让结果出错');
  });

  it('结论口播化（冒烟 5/5 结论都是 Markdown）：第一句直接回答、≤3 句、纯文本口语、不用 Markdown / 链接 / 域名 / emoji，细节放内容块', () => {
    expect(prompt).toContain('第一句直接回答问题，全文不超过 3 句，纯文本口语');
    expect(prompt).toContain('不用 Markdown（加粗、标题、列表、表格、分隔线），不写链接、域名和 emoji');
    expect(prompt).toContain('细节、表格、长列表、来源一律用 publish_content_block 登记成内容卡片');
    // 10-10：「在屏幕上」只在真登记了内容卡片 / 开了画布时才能说；搜索结果卡片在过程组里、任务结束就收起，不算
    expect(prompt).toContain('这时结论里才可以说一句"详细内容在屏幕上"，两样都没做就不要说"在屏幕上 / 已展示 / 卡片里有"');
    expect(prompt).toContain('没登记内容卡片也没开画布就不能说「在屏幕上」');
    expect(prompt).toContain('任务结束就收起，不算放到屏幕上');
    expect(prompt).not.toContain('界面会自动展示卡片');
    expect(prompt).toContain('结论必须是带实际答案的陈述句');
  });

  it('主动调度：互不依赖的子目标同轮并发；重活交 run_agent 且任务描述自包含；拆分细则指向编排协议（不重复）', () => {
    expect(prompt).toContain('同一轮里一次发出多个工具调用');
    expect(prompt).toContain('run_agent');
    expect(prompt).toMatch(/目标、输入材料、交付物、约束/);
    expect(prompt).toContain('见下方[编排]');
    // 什么时候拆 / 派给谁 / 怎么汇总只在编排协议里讲一遍
    expect(prompt).not.toContain('run_subtask');
    expect(prompt).not.toContain('什么时候拆');
  });

  it('编排协议：何时拆、派给谁（run_agent / run_subtask / 自己做）、同轮并行、自包含、汇总口播、中途汇报', () => {
    const protocol = brainPlugin.BACKGROUND_ORCHESTRATION_PROTOCOL;
    expect(protocol).toContain('[编排：并行工具与子任务]');
    expect(protocol).toContain('两个以上互不依赖的子目标、而且每个都要多步调研（搜索、读网页、核对、汇总）时，拆开并行做');
    expect(protocol).toContain('run_agent');
    expect(protocol).toContain('run_subtask');
    expect(protocol).toContain('一两次工具调用就能拿到的，在同一轮里并行调工具自己做，不要派');
    expect(protocol).toContain('一个子目标派一个、在同一轮里一起派');
    expect(protocol).toContain('同一轮里一次全部发出');
    expect(protocol).toContain('自包含');
    expect(protocol).toContain('一句可以直接口播的结论');
    expect(protocol).toContain('卡片或内容块');
    expect(protocol).toContain('中途汇报');
    // 不重复前台委派协议的【回复:id】细则，只引用
    expect(protocol).not.toContain('【回复:');
    // 静态：不含任何时间戳 / 会话号这类易变内容
    expect(protocol).not.toMatch(/\d{4}-\d{2}-\d{2}|session_id|current_time/);
    const without = brainPlugin.BACKGROUND_ORCHESTRATION_PROTOCOL_WITHOUT_SUBTASKS;
    expect(without).not.toContain('run_subtask');
    expect(without).not.toContain('子任务也不能');
    expect(without).toContain('run_agent');
  });

  it('子任务提示词：只完成给定目标、按交付物格式、不与用户对话、缺信息按假设并注明', () => {
    const subtask = brainPlugin.SUBTASK_SYSTEM_PROMPT;
    expect(subtask).toContain('只完成任务正文里给定的那一个子目标');
    expect(subtask).toContain('交付物格式');
    expect(subtask).toContain('不能和用户对话、不能提问');
    expect(subtask).toContain('按最合理的假设继续，并在结果开头注明假设');
    expect(subtask).not.toContain('run_subtask');
  });

  it('结论红线：带实际答案的陈述句，反问/报错会被语音模型沉默吞掉', () => {
    expect(prompt).toContain('结论必须是带实际答案的陈述句');
    expect(prompt).toContain('沉默吞掉');
  });

  it('前台委派协议：路由器语义（无关需求另开并行任务）+ 中途汇报 + 口头回答', () => {
    const protocol = brainPlugin.BACKGROUND_DELEGATION_PROTOCOL;
    expect(protocol).toContain('另开一个并行任务');
    expect(protocol).toContain('【回复:较早那条的 id】');
    expect(protocol).toContain('ask_user');
  });
});
