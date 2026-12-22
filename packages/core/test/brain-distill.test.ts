/**
 * 记忆提炼 + 规则生成单测（§7 / §3-§4）：
 * - distillMemory：任务收尾一次 LLM 调用 → L2 kind='distilled' + 长期记忆事件（memory_events）；
 *   模型只能沿用列给它的已有事件 id（编造的 id 降级为新建）；同 task 防抖只提炼一次；
 *   无 LLM key 时跳过（不落库、不抛错）。
 * - proposeRules：候选规则落库 source='brain' enabled=false（安全闸）、trigger 限
 *   keyword/schedule（不合格候选折叠）、bus topic 'rules' 通知；
 *   rule-gate listPending/enable 闭环。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage } from '@cpmo/protocol';
import { BUS_TOPIC_RULES, MEMORY_DB, MEMORY_KIND_DISTILLED } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

/** 按 system prompt 分流的假 LLM：ReAct 收口 / 记忆提炼 / 规则生成。 */
class DistillLlm implements LlmClient {
  distillCalls = 0;
  ruleCalls = 0;
  lastDistillUser = '';
  reusableIntent: boolean;
  /** 提炼输出的 events；默认一条新偏好 + 一条带编造 id 的事实。 */
  events: unknown[] = [
    { id: null, kind: 'preference', title: '早间新闻', summary: '用户希望每天早上七点听新闻播报。', status: 'unknown', time: '每天早上七点' },
    { id: 'mev_made_up', kind: 'fact', title: '起床时间', summary: '用户早上七点起床。', status: 'unknown', time: null },
  ];

  constructor(reusableIntent = true) {
    this.reusableIntent = reusableIntent;
  }

  async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
    const system = messages[0]?.content ?? '';
    if (system.includes('记忆提炼器')) {
      this.distillCalls += 1;
      this.lastDistillUser = messages[1]?.content ?? '';
      return {
        content: JSON.stringify({
          l2Summary: '完整记录：用户要求每天早上七点播报新闻，任务已确认可行。',
          events: this.events,
          reusableIntent: this.reusableIntent,
        }),
        toolCalls: [],
      };
    }
    if (system.includes('规则生成器')) {
      this.ruleCalls += 1;
      return {
        // 带围栏噪声 + 一条不合格候选（trigger.kind='face' 超出 keyword/schedule 白名单）
        content:
          '```json\n' +
          JSON.stringify([
            {
              trigger: { kind: 'schedule', params: { expr: '0 7 * * *' } },
              action: { kind: 'speak', payload: { text: '早上好，为你播报新闻。' } },
            },
            {
              trigger: { kind: 'face', params: { faceId: 'x' } },
              action: { kind: 'speak', payload: { text: '不该出现' } },
            },
          ]) +
          '\n```',
        toolCalls: [],
      };
    }
    return { content: '结论：每天早上七点播报新闻，可以安排。', toolCalls: [] };
  }
}

const contexts: Context[] = [];
let savedBrainKey: string | undefined;

beforeEach(() => {
  savedBrainKey = process.env.BRAIN_API_KEY;
  delete process.env.BRAIN_API_KEY;
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  if (savedBrainKey !== undefined) process.env.BRAIN_API_KEY = savedBrainKey;
});

async function buildCtx(llm?: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(ruleGatePlugin);
    ctx.plugin(brainPlugin, llm !== undefined ? { llm } : {});
  await ctx.start();
  // 本套测试验证提炼机制本身：关掉琐碎任务闸（闸行为在 brain-progress.test.ts 单独覆盖）
  ctx.configCenter.set('memory', 'distillSkipTrivial', false);
  contexts.push(ctx);
  return ctx;
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

function countDistilled(ctx: Context, taskId: string): number {
  const row = ctx.sqlite.db
    .prepare('SELECT COUNT(*) AS n FROM memory_l2 WHERE kind = ? AND task_id = ?')
    .get(MEMORY_KIND_DISTILLED, taskId) as { n: number };
  return row.n;
}

describe('brain 记忆提炼 distillMemory', () => {
  it('任务收尾自动提炼：L2 distilled + 长期记忆事件；编造 id 降级为新建；同 task 防抖', async () => {
    const llm = new DistillLlm(false);
    const ctx = await buildCtx(llm);
    const task = ctx.brain.delegate('每天早上七点播报新闻');
    await waitFor(() => countDistilled(ctx, task.id) > 0 && ctx.memory.events().length > 0, 'distilled row + events');

    // L2：kind='distilled' 落大块提炼
    expect(countDistilled(ctx, task.id)).toBe(1);
    // 长期记忆事件：两条都落库，来源记到这次任务；编造的 id 不被采用
    const events = ctx.memory.events();
    expect(events.map((event) => event.title).sort()).toEqual(['早间新闻', '起床时间']);
    expect(events.every((event) => event.id.startsWith('mev_') && event.id !== 'mev_made_up')).toBe(true);
    expect(events[0]!.sources).toEqual([{ type: 'task', taskId: task.id }]);
    expect(ctx.memory.buildLongTermMemory()).toContain('早间新闻');

    // 防抖：同 task 再触发不再调 LLM、不重复落库
    expect(llm.distillCalls).toBe(1);
    await ctx.brain.distillMemory(task);
    expect(llm.distillCalls).toBe(1);
    expect(countDistilled(ctx, task.id)).toBe(1);
  });

  it('无 LLM key（任务模型未配置）：任务如实失败，不提炼、不落库、不抛错', async () => {
    const ctx = await buildCtx(); // 不注入 llm 且 BRAIN_API_KEY 已清 → 未配置，llmReady=false
    const task = ctx.brain.delegate('随便一个请求');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'failed', 'task failed');
    expect(ctx.brain.observe(task.id)?.error).toContain('任务模型未配置');
    // 失败任务不走提炼收尾，无提炼落库
    expect(countDistilled(ctx, task.id)).toBe(0);
    expect(ctx.memory.events()).toHaveLength(0);
  });

  it('已有事件列给模型；沿用其 id 即原地更新状态（待办完成）', async () => {
    const llm = new DistillLlm(false);
    const ctx = await buildCtx(llm);
    const seeded = ctx.memory.applyEvents(
      [{ id: null, kind: 'task', title: '提交周报', summary: '周五前把周报发给主管。', status: 'open', time: '周五' }],
      { type: 'tool' },
    ).written[0]!;
    llm.events = [
      { id: seeded.id, kind: 'task', title: '提交周报', summary: '周报已经发给主管。', status: 'completed', time: '周五' },
    ];
    const task = ctx.brain.delegate('周报已经发了，帮我记一下');
    await waitFor(() => countDistilled(ctx, task.id) > 0 && ctx.memory.event(seeded.id)?.status === 'completed', 'event updated');

    expect(llm.lastDistillUser).toContain(seeded.id);
    expect(ctx.memory.events()).toHaveLength(1);
    const updated = ctx.memory.event(seeded.id)!;
    expect(updated.summary).toBe('周报已经发给主管。');
    expect(updated.sources).toEqual([{ type: 'task', taskId: task.id }, { type: 'tool' }]);
    // 已完成的待办不再注入
    expect(ctx.memory.buildLongTermMemory()).not.toContain('提交周报');
  });
});

describe('brain 规则生成 proposeRules + rule-gate 闭环', () => {
  it('候选规则落库 source=brain enabled=false；不合格 trigger 折叠；bus rules 通知；listPending/enable 闭环', async () => {
    const llm = new DistillLlm(true); // reusableIntent=true → distill 级联 proposeRules
    const ctx = await buildCtx(llm);
    const busMessages: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_RULES, (message) => {
      busMessages.push(message);
    }, { subscriber: 'test:brain-distill' });

    const task = ctx.brain.delegate('每天早上七点播报新闻');
    await waitFor(() => ctx.ruleGate.listPending('brain').length > 0, 'pending rules');

    // 落库：source='brain'、enabled=false（安全闸）、face 候选被折叠只剩 schedule 一条
    const pending = ctx.ruleGate.listPending('brain');
    expect(pending).toHaveLength(1);
    const rule = pending[0]!;
    expect(rule.source).toBe('brain');
    expect(rule.enabled).toBe(false);
    expect(rule.trigger.kind).toBe('schedule');
    const dbRow = ctx.sqlite.db.prepare('SELECT enabled FROM rules WHERE id = ?').get(rule.id) as {
      enabled: number;
    };
    expect(dbRow.enabled).toBe(0);

    // bus topic 'rules' 通知
    await waitFor(() => busMessages.length > 0, 'bus rules message');
    expect(busMessages[0]!.source).toBe('brain');
    expect(busMessages[0]!.body_ref).toBe(task.id);

    // 人在规则闸页启用 → 移出 pending、db enabled=1
    expect(ctx.ruleGate.enable(rule.id)).toBe(true);
    expect(ctx.ruleGate.listPending('brain')).toHaveLength(0);
    const enabledRow = ctx.sqlite.db.prepare('SELECT enabled FROM rules WHERE id = ?').get(rule.id) as {
      enabled: number;
    };
    expect(enabledRow.enabled).toBe(1);
    // 不存在的 id 启用失败
    expect(ctx.ruleGate.enable('rule_missing')).toBe(false);
  });

  it('直接调用 proposeRules 返回落库后的规则数组', async () => {
    const llm = new DistillLlm(false);
    const ctx = await buildCtx(llm);
    const rules = await ctx.brain.proposeRules('用户每天早上要听新闻');
    expect(rules).toHaveLength(1);
    expect(rules[0]!.enabled).toBe(false);
    expect(rules[0]!.trigger.kind).toBe('schedule');
    expect(llm.ruleCalls).toBe(1);
  });
});
