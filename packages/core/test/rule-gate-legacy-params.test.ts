/**
 * 规则闸参数键口径与旧键兼容（plugins/rule-gate/params）：
 * 10-16 前管理面「新建规则」表单写错了键（face→person、event→event、tool→tool、delegate→prompt、schedule→expr），
 * 后端读的是 personId / topic / name / request / jobId。表单已改成写规范键；存量规则不迁移，读取侧兼容：
 * - 纯函数：候选集合并、face 按姓名 / id 匹配旧键、event 旧键兜读、规范键优先、expr-only 判定、payload 规范化；
 * - 全链路（真 Context）：旧键规则照原意命中 / 执行——person 只认那个人（修前任何人都触发）、event 旧键能触发
 *   （修前从不触发）、tool / delegate 旧键能执行（修前 payload 校验失败）；expr-only 定时规则 = 未绑定、不触发
 *   （10-16 拍板：定时任务现在到点真执行，旧规则再「匹配全部」会让任何一个定时任务到点都多发一个动作；
 *   绑定判定见 @cpmo/protocol scheduleRuleBinding，与定时任务执行的整栈用例在 cron-execution.test.ts）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, PerceptionEvent, Rule } from '@cpmo/protocol';
import { BUS_TOPIC_CRON, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import {
  LEGACY_ACTION_PAYLOAD_KEYS,
  LEGACY_TRIGGER_PARAM_KEYS,
  eventRuleTopic,
  faceRuleMatches,
  isLegacyExprSchedule,
  normalizeActionPayload,
  paramCandidates,
} from '../src/plugins/rule-gate/params';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const instantLlm: LlmClient = {
  chat: async () => ({ content: '好的。', toolCalls: [] }),
};

async function buildCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { llm: instantLlm });
  ctx.plugin(ruleGatePlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function makeRule(partial: Partial<Rule> & Pick<Rule, 'id' | 'trigger' | 'action'>): Rule {
  return { source: 'user', priority: 2, cooldown_ms: 0, enabled: true, ...partial };
}

function faceEvent(personId: string, personName: string): PerceptionEvent {
  return { kind: 'face', personId, personName, confidence: 0.8, ts: Date.now() };
}

function busMessage(topic: string, bodyRef?: string, source = 'cron'): BusMessage {
  return {
    id: 'msg1',
    topic,
    priority: 1,
    summary: 'x',
    source,
    hop: 0,
    max_hop: 4,
    created_at: Date.now(),
    ...(bodyRef !== undefined ? { body_ref: bodyRef } : {}),
  };
}

describe('旧键表', () => {
  it('触发 / 动作的旧键与管理面 10-16 前写入的一致', () => {
    expect(LEGACY_TRIGGER_PARAM_KEYS).toEqual({ face: 'person', event: 'event', schedule: 'expr' });
    expect(LEGACY_ACTION_PAYLOAD_KEYS).toEqual({ tool: 'tool', delegate: 'prompt' });
  });
});

describe('参数读取纯函数', () => {
  it('paramCandidates：单数 + 复数合并，空串与非字符串跳过', () => {
    expect(paramCandidates({ keyword: '小助手', keywords: ['管家', '', 3] }, 'keyword', 'keywords')).toEqual(['小助手', '管家']);
    expect(paramCandidates({}, 'keyword', 'keywords')).toEqual([]);
  });

  it('faceRuleMatches：规范键 personId(s) / 通配；旧键 person 按姓名或 id；都没有 = 任意人', () => {
    expect(faceRuleMatches({ personId: 'p1' }, 'p1', '张三')).toBe(true);
    expect(faceRuleMatches({ personId: 'p1' }, 'p2', '李四')).toBe(false);
    expect(faceRuleMatches({ personIds: ['*'] }, 'p9', '王五')).toBe(true);
    expect(faceRuleMatches({}, 'p9', '王五')).toBe(true);
    expect(faceRuleMatches({ person: '张三' }, 'p1', '张三')).toBe(true);
    expect(faceRuleMatches({ person: '张三' }, 'p2', '李四')).toBe(false);
    expect(faceRuleMatches({ person: 'p1' }, 'p1')).toBe(true);
    expect(faceRuleMatches({ person: '张三' }, 'p1')).toBe(false);
    // 规范键与旧键并存：任一命中即命中
    expect(faceRuleMatches({ personId: 'p2', person: '张三' }, 'p1', '张三')).toBe(true);
  });

  it('eventRuleTopic：topic 优先，旧键 event 兜读，都没有 = undefined', () => {
    expect(eventRuleTopic({ topic: 'sub-agent.done', event: 'old' })).toBe('sub-agent.done');
    expect(eventRuleTopic({ event: 'sub-agent.done' })).toBe('sub-agent.done');
    expect(eventRuleTopic({ topic: '' })).toBeUndefined();
    expect(eventRuleTopic({})).toBeUndefined();
  });

  it('isLegacyExprSchedule：只有 expr、没绑定定时任务（jobId / jobIds）的才算旧规则', () => {
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBe(true);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *', jobId: 'job7' } })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *', jobIds: ['job7'] } })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '' } })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: {} })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'keyword', params: { expr: 'x' } })).toBe(false);
  });

  it('normalizeActionPayload：旧键补成规范键，规范键优先，其余字段保留', () => {
    expect(normalizeActionPayload({ kind: 'tool', payload: { tool: 'quick_time', args: { a: 1 } } })).toEqual({ tool: 'quick_time', name: 'quick_time', args: { a: 1 } });
    expect(normalizeActionPayload({ kind: 'tool', payload: { name: 'greet', tool: 'old' } })).toEqual({ name: 'greet', tool: 'old' });
    expect(normalizeActionPayload({ kind: 'delegate', payload: { prompt: '查天气', mode: 'deep' } })).toEqual({ prompt: '查天气', request: '查天气', mode: 'deep' });
    expect(normalizeActionPayload({ kind: 'delegate', payload: { request: '新', prompt: '旧' } })).toEqual({ request: '新', prompt: '旧' });
    const speak = { kind: 'speak' as const, payload: { text: '你好' } };
    expect(normalizeActionPayload(speak)).toBe(speak.payload);
  });
});

describe('旧键规则全链路照原意生效', () => {
  it('face 旧键 person：只认那个人（修前任何已注册的人都触发）', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_face_legacy', trigger: { kind: 'face', params: { person: '张三' } }, action: { kind: 'speak', payload: { text: '张三好' } } }),
    );
    expect(ctx.ruleGate.matchPerception(faceEvent('p_zs', '张三')).map((hit) => hit.rule.id)).toEqual(['rule_face_legacy']);
    expect(ctx.ruleGate.matchPerception(faceEvent('p_ls', '李四'))).toEqual([]);
  });

  it('event 旧键 event：能按 topic 触发（修前从不触发）', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_event_legacy', trigger: { kind: 'event', params: { event: 'sub-agent.done' } }, action: { kind: 'speak', payload: { text: '子智能体做完了' } } }),
    );
    expect(ctx.ruleGate.matchBusMessage(busMessage('sub-agent.done', undefined, 'sub-agent')).map((hit) => hit.rule.id)).toEqual(['rule_event_legacy']);
    expect(ctx.ruleGate.matchBusMessage(busMessage('sub-agent.failed', undefined, 'sub-agent'))).toEqual([]);
  });

  it('schedule 只有 expr：未绑定、哪个定时任务到点都不触发；选了 jobId 的只认那一个；不带参数的 = 全部', async () => {
    const ctx = await buildCtx();
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_sched_expr', trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'speak', payload: { text: '到点了' } } }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_sched_job', trigger: { kind: 'schedule', params: { jobId: 'job7' } }, action: { kind: 'speak', payload: { text: '七点' } } }),
    );
    ctx.ruleGate.upsertRule(
      makeRule({ id: 'rule_sched_all', trigger: { kind: 'schedule', params: {} }, action: { kind: 'speak', payload: { text: '有定时任务到点' } } }),
    );
    expect(ctx.ruleGate.matchBusMessage(busMessage(BUS_TOPIC_CRON, 'job7')).map((hit) => hit.rule.id).sort()).toEqual(['rule_sched_all', 'rule_sched_job']);
    expect(ctx.ruleGate.matchBusMessage(busMessage(BUS_TOPIC_CRON, 'job8')).map((hit) => hit.rule.id)).toEqual(['rule_sched_all']);
  });

  it('tool 旧键 tool：照常执行（修前 payload 校验失败）', async () => {
    const ctx = await buildCtx();
    const calls: Array<Record<string, unknown>> = [];
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'greet', description: 'x', parameters: { type: 'object', properties: {} } } },
      execute: async (args) => {
        calls.push(args);
        return { spoken: '灯已打开' };
      },
    });
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({ id: 'rule_tool_legacy', trigger: { kind: 'keyword', params: {} }, action: { kind: 'tool', payload: { tool: 'greet' } } }),
      matchedAt: Date.now(),
      matched: '小助手',
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.detail).toContain('灯已打开');
    expect(calls).toEqual([{}]);
  });

  it('delegate 旧键 prompt：照常发起后台任务（修前 payload 校验失败）', async () => {
    const ctx = await buildCtx();
    const outcome = await ctx.ruleGate.fireReflex({
      rule: makeRule({ id: 'rule_delegate_legacy', trigger: { kind: 'keyword', params: {} }, action: { kind: 'delegate', payload: { prompt: '总结今天的日程变化' } } }),
      matchedAt: Date.now(),
      matched: '小助手',
    });
    expect(outcome.status).toBe('ok');
    expect(ctx.brain.list().some((task) => task.request === '总结今天的日程变化')).toBe(true);
  });
});
