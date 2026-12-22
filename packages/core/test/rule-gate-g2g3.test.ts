/**
 * 规则闸 G2/G3 实装单测（§4）：
 * - G2 keyword/face 真实 params 匹配（单数/复数键、'*' 通配、无候选=任意）+ cooldown 生效；
 * - G2 schedule/event 总线消息匹配（cron jobId、event topic、rule-gate 自身消息防回环）；
 * - G3 三类 action 执行：tool（经大脑工具面）/ speak（小脑通道 BusMessage）/
 *   delegate（brain.delegate），执行超时保护，命中事实广播（防裂脑）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, PerceptionEvent, Rule } from '@cpmo/protocol';
import { BUS_TOPIC_CEREBELLUM_STANDALONE, BUS_TOPIC_CRON, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

/** 收口即答的假 LLM（delegate 动作只验证任务发起，不看内容）。 */
const instantLlm: LlmClient = {
  chat: async () => ({ content: '好的。', toolCalls: [] }),
};

async function buildCtx(options: { withBrain?: boolean } = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.withBrain !== false) ctx.plugin(brainPlugin, { llm: instantLlm });
  ctx.plugin(ruleGatePlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function makeRule(partial: Partial<Rule> & Pick<Rule, 'id' | 'trigger' | 'action'>): Rule {
  return {
    source: 'user',
    priority: 2,
    cooldown_ms: 0,
    enabled: true,
    ...partial,
  };
}

function wakeEvent(keyword: string, ts = Date.now()): PerceptionEvent {
  return { kind: 'wake', keyword, confidence: 1, ts };
}

function faceEvent(personId: string, ts = Date.now()): PerceptionEvent {
  return { kind: 'face', personId, personName: `名字-${personId}`, confidence: 0.8, ts };
}

describe('G2 keyword/face 匹配 + cooldown', () => {
  it('keyword 规则按命中词匹配（单数/复数键；无候选=任意唤醒词）', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_kw_single',
        trigger: { kind: 'keyword', params: { keyword: '小助手' } },
        action: { kind: 'speak', payload: { text: '我在' } },
      }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_kw_list',
        trigger: { kind: 'keyword', params: { keywords: ['管家', '小炮'] } },
        action: { kind: 'speak', payload: { text: '来了' } },
      }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_kw_any',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'speak', payload: { text: '任意唤醒' } },
      }),
    );

    const hits = ctx.ruleGate.matchPerception(wakeEvent('小助手'));
    expect(hits.map((hit) => hit.rule.id).sort()).toEqual(['rule_kw_any', 'rule_kw_single']);
    // 人脸事件不触发 keyword 规则
    expect(ctx.ruleGate.matchPerception(faceEvent('p1')).map((h) => h.rule.id)).toEqual([]);
    // 复数键命中
    expect(ctx.ruleGate.matchPerception(wakeEvent('小炮')).map((h) => h.rule.id).sort()).toEqual([
      'rule_kw_any',
      'rule_kw_list',
    ]);
  });

  it('face 规则按 personId 匹配（"*" 通配），cooldown_ms 生效', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_face_zhangsan',
        trigger: { kind: 'face', params: { personId: 'p_zhangsan' } },
        action: { kind: 'speak', payload: { text: '张三好' } },
        cooldown_ms: 60_000,
      }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_face_any',
        trigger: { kind: 'face', params: { personIds: ['*'] } },
        action: { kind: 'speak', payload: { text: '有人来' } },
      }),
    );

    const now = 1_000_000;
    const first = ctx.ruleGate.matchPerception(faceEvent('p_zhangsan', now), now);
    expect(first.map((hit) => hit.rule.id).sort()).toEqual(['rule_face_any', 'rule_face_zhangsan']);
    // 冷却期内：定向规则被拦，通配规则（cooldown=0）继续命中
    const second = ctx.ruleGate.matchPerception(faceEvent('p_zhangsan', now + 1_000), now + 1_000);
    expect(second.map((hit) => hit.rule.id)).toEqual(['rule_face_any']);
    // 冷却期满恢复
    const third = ctx.ruleGate.matchPerception(faceEvent('p_zhangsan', now + 61_000), now + 61_000);
    expect(third.map((hit) => hit.rule.id).sort()).toEqual(['rule_face_any', 'rule_face_zhangsan']);
    // 其他人不触发定向规则
    const other = ctx.ruleGate.matchPerception(faceEvent('p_lisi', now + 120_000), now + 120_000);
    expect(other.map((hit) => hit.rule.id)).toEqual(['rule_face_any']);
  });
});

describe('G2 schedule/event 总线匹配', () => {
  const busMessage = (topic: string, bodyRef?: string, source = 'cron'): BusMessage => ({
    id: 'msg1',
    topic,
    priority: 1,
    summary: 'x',
    source,
    hop: 0,
    max_hop: 4,
    created_at: Date.now(),
    ...(bodyRef !== undefined ? { body_ref: bodyRef } : {}),
  });

  it('schedule 规则匹配 cron 消息（jobId 定向 / 缺省全匹配）；event 规则匹配 topic；rule-gate 消息防回环', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_sched_all',
        trigger: { kind: 'schedule', params: {} },
        action: { kind: 'speak', payload: { text: '到点了' } },
      }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_sched_job7',
        trigger: { kind: 'schedule', params: { jobId: 'job7' } },
        action: { kind: 'speak', payload: { text: '七点新闻' } },
      }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_event_done',
        trigger: { kind: 'event', params: { topic: 'brain.task.done' } },
        action: { kind: 'speak', payload: { text: '任务完成' } },
      }),
    );

    expect(ctx.ruleGate.matchBusMessage(busMessage(BUS_TOPIC_CRON, 'job7')).map((h) => h.rule.id).sort()).toEqual([
      'rule_sched_all',
      'rule_sched_job7',
    ]);
    expect(ctx.ruleGate.matchBusMessage(busMessage(BUS_TOPIC_CRON, 'other')).map((h) => h.rule.id)).toEqual([
      'rule_sched_all',
    ]);
    expect(
      ctx.ruleGate.matchBusMessage(busMessage('brain.task.done', undefined, 'brain')).map((h) => h.rule.id),
    ).toEqual(['rule_event_done']);
    // 防回环：rule-gate 自己发的消息不参与匹配
    expect(ctx.ruleGate.matchBusMessage(busMessage('brain.task.done', undefined, 'rule-gate'))).toEqual([]);
  });
});

describe('G3 反射弧执行', () => {
  it('tool：经大脑工具面执行并回传口播结论', async () => {
    const ctx = await buildCtx();
    const calls: Array<Record<string, unknown>> = [];
    ctx.brain.toolExecutor.register({
      definition: {
        type: 'function',
        function: { name: 'greet', description: 'x', parameters: { type: 'object', properties: {} } },
      },
      execute: async (args) => {
        calls.push(args);
        return { spoken: '灯已打开' };
      },
    });
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_tool',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'tool', payload: { name: 'greet', args: { room: 'living' } } },
      }),
      matchedAt: Date.now(),
      matched: '小助手',
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.detail).toContain('灯已打开');
    expect(calls).toEqual([{ room: 'living' }]);
  });

  it('speak：发 input.standalone 形态 BusMessage 给小脑通道，且触发事实广播（防裂脑）', async () => {
    const ctx = await buildCtx();
    const spoken: BusMessage[] = [];
    const fired: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_CEREBELLUM_STANDALONE, (message) => void spoken.push(message), { subscriber: 'test:rule-gate' });
    ctx.bus.subscribe('rule-gate.reflex.fired', (message) => void fired.push(message), { subscriber: 'test:rule-gate' });
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_speak',
        trigger: { kind: 'face', params: {} },
        action: { kind: 'speak', payload: { text: '张三来了，你好呀' } },
      }),
      matchedAt: Date.now(),
      matched: '张三',
    });
    expect(outcome.status).toBe('ok');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(spoken).toHaveLength(1);
    expect(spoken[0]?.summary).toBe('张三来了，你好呀');
    expect(spoken[0]?.source).toBe('rule-gate');
    expect(fired).toHaveLength(1);
    expect(fired[0]?.summary).toContain('rule_speak');
  });

  it('delegate：brain.delegate 发起委派任务', async () => {
    const ctx = await buildCtx();
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_delegate',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'delegate', payload: { request: '查一下明天天气' } },
      }),
      matchedAt: Date.now(),
      matched: '小助手',
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.detail).toMatch(/task_/);
    expect(ctx.brain.list().some((task) => task.request === '查一下明天天气')).toBe(true);
  });

  it('tool 执行超时：outcome=timeout，不悬挂不抛出', async () => {
    const ctx = await buildCtx();
    ctx.configCenter.set('rule-gate', 'g3ActionTimeoutMs', 50);
    ctx.brain.toolExecutor.register({
      definition: {
        type: 'function',
        function: { name: 'hang', description: 'x', parameters: { type: 'object', properties: {} } },
      },
      execute: () => new Promise(() => undefined), // 永不返回
    });
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_hang',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'tool', payload: { name: 'hang' } },
      }),
      matchedAt: Date.now(),
      matched: 'x',
    });
    expect(outcome.status).toBe('timeout');
  });

  it('brain 缺席：tool/delegate 折叠为 failed（speak 照常可用）', async () => {
    const ctx = await buildCtx({ withBrain: false });
    const toolOutcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_no_brain',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'tool', payload: { name: 'x' } },
      }),
      matchedAt: Date.now(),
      matched: 'x',
    });
    expect(toolOutcome.status).toBe('failed');
    expect(toolOutcome.detail).toContain('brain');
    const speakOutcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({
        id: 'rule_no_brain_speak',
        trigger: { kind: 'keyword', params: {} },
        action: { kind: 'speak', payload: { text: '好' } },
      }),
      matchedAt: Date.now(),
      matched: 'x',
    });
    expect(speakOutcome.status).toBe('ok');
  });

  it('handlePerception 全链路：G1 放行 → G2 命中 → G3 执行（过期事件被 G1 拦）', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({
        id: 'rule_e2e',
        trigger: { kind: 'keyword', params: { keyword: '小助手' } },
        action: { kind: 'speak', payload: { text: '来了' } },
      }),
    );
    const outcomes = await ctx.ruleGate.handlePerception(wakeEvent('小助手'));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.status).toBe('ok');
    // 过期事件（超 G1 TTL）被硬闸拦下
    const stale = await ctx.ruleGate.handlePerception(wakeEvent('小助手', Date.now() - 60_000));
    expect(stale).toEqual([]);
  });
});
