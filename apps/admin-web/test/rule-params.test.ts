/**
 * 自动化页规则表单的参数键口径（utils/ruleParams）：
 * - 表单写 rule-gate 真正读取的键：keyword→keyword、face→personId、schedule→jobId（不选=匹配全部）、event→topic；
 *   speak→text、tool→name、delegate→request（与 core plugins/rule-gate/params 对照，那边另有单测）；
 * - 编辑保存时清掉同类型的旧键（person / expr / event / tool / prompt），保留表单不管的键（keywords、args、mode）；
 *   换了类型不带旧参数；source 沿用原规则；
 * - 编辑回填：规范键优先、旧键兜读（face 的旧键是姓名不是 id，不回填）；
 * - 定时规则的绑定判定（scheduleRuleBinding，与 @cpmo/protocol 的逐条对照在 schedule-rule-binding.test.tsx）：
 *   没绑定定时任务的（只有 expr 的旧规则、任务模型自拟的 {cron}）= 未绑定、规则闸不触发，界面提示重新选择定时任务。
 */
import { describe, expect, it } from 'vitest';
import type { Rule } from '../src/types/api';
import {
  ACTION_PAYLOAD_KEYS,
  LEGACY_ACTION_PAYLOAD_KEYS,
  LEGACY_TRIGGER_PARAM_KEYS,
  OPTIONAL_TRIGGER_PARAM,
  RULE_FORM_DEFAULTS,
  TRIGGER_PARAM_KEYS,
  actionPayloadValue,
  buildActionPayload,
  buildTriggerParams,
  UNBOUND_SCHEDULE_TITLE,
  isLegacyExprSchedule,
  isUnboundSchedule,
  legacyScheduleExpr,
  ruleFormValuesOf,
  ruleWriteBody,
  triggerParamValue,
  unboundScheduleReason,
} from '../src/utils/ruleParams';

function rule(partial: Partial<Rule> & Pick<Rule, 'trigger' | 'action'>): Rule {
  return { id: 'rule_1', source: 'user', priority: 2, cooldown_ms: 30_000, enabled: true, ...partial };
}

describe('键表', () => {
  it('规范键 = rule-gate 读取的键；旧键 = 10-16 前表单写的键', () => {
    expect(TRIGGER_PARAM_KEYS).toEqual({ keyword: 'keyword', face: 'personId', schedule: 'jobId', event: 'topic' });
    expect(ACTION_PAYLOAD_KEYS).toEqual({ speak: 'text', tool: 'name', delegate: 'request' });
    expect(LEGACY_TRIGGER_PARAM_KEYS).toEqual({ face: 'person', schedule: 'expr', event: 'event' });
    expect(LEGACY_ACTION_PAYLOAD_KEYS).toEqual({ tool: 'tool', delegate: 'prompt' });
    expect([...OPTIONAL_TRIGGER_PARAM]).toEqual(['schedule']);
  });
});

describe('buildTriggerParams', () => {
  it('写规范键；定时不选 = 空参数（匹配全部）', () => {
    expect(buildTriggerParams('keyword', ' 小助手 ')).toEqual({ keyword: '小助手' });
    expect(buildTriggerParams('face', 'p_zs')).toEqual({ personId: 'p_zs' });
    expect(buildTriggerParams('schedule', 'job7')).toEqual({ jobId: 'job7' });
    expect(buildTriggerParams('schedule', undefined)).toEqual({});
    expect(buildTriggerParams('schedule', '')).toEqual({});
    expect(buildTriggerParams('event', 'sub-agent.done')).toEqual({ topic: 'sub-agent.done' });
  });

  it('编辑：清掉同类型旧键，保留其它键', () => {
    expect(buildTriggerParams('schedule', 'job7', { expr: '0 8 * * *' })).toEqual({ jobId: 'job7' });
    expect(buildTriggerParams('schedule', undefined, { expr: '0 8 * * *' })).toEqual({});
    expect(buildTriggerParams('face', 'p_zs', { person: '张三' })).toEqual({ personId: 'p_zs' });
    expect(buildTriggerParams('event', 'a.b', { event: 'old' })).toEqual({ topic: 'a.b' });
    expect(buildTriggerParams('keyword', '小助手', { keyword: '旧词', keywords: ['管家'] })).toEqual({ keyword: '小助手', keywords: ['管家'] });
  });
});

describe('buildActionPayload', () => {
  it('写规范键；编辑时清旧键、保留 args / mode', () => {
    expect(buildActionPayload('speak', '你好')).toEqual({ text: '你好' });
    expect(buildActionPayload('tool', 'quick_time')).toEqual({ name: 'quick_time' });
    expect(buildActionPayload('delegate', '总结日程')).toEqual({ request: '总结日程' });
    expect(buildActionPayload('tool', 'greet', { tool: 'old', args: { room: 'a' } })).toEqual({ name: 'greet', args: { room: 'a' } });
    expect(buildActionPayload('delegate', '新提示', { prompt: '旧提示', mode: 'deep' })).toEqual({ request: '新提示', mode: 'deep' });
  });
});

describe('编辑回填', () => {
  it('triggerParamValue：规范键优先；event 旧键兜读；face 旧键（姓名）不回填', () => {
    expect(triggerParamValue({ kind: 'schedule', params: { jobId: 'job7' } })).toBe('job7');
    expect(triggerParamValue({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBeUndefined();
    expect(triggerParamValue({ kind: 'event', params: { event: 'a.b' } })).toBe('a.b');
    expect(triggerParamValue({ kind: 'event', params: { topic: 'x', event: 'a.b' } })).toBe('x');
    expect(triggerParamValue({ kind: 'face', params: { person: '张三' } })).toBeUndefined();
    expect(triggerParamValue({ kind: 'face', params: { personId: 'p_zs' } })).toBe('p_zs');
  });

  it('actionPayloadValue：规范键优先，旧键兜读', () => {
    expect(actionPayloadValue({ kind: 'tool', payload: { tool: 'quick_time' } })).toBe('quick_time');
    expect(actionPayloadValue({ kind: 'tool', payload: { name: 'greet', tool: 'old' } })).toBe('greet');
    expect(actionPayloadValue({ kind: 'delegate', payload: { prompt: '旧' } })).toBe('旧');
    expect(actionPayloadValue({ kind: 'speak', payload: { text: '你好' } })).toBe('你好');
    expect(actionPayloadValue({ kind: 'speak', payload: {} })).toBeUndefined();
  });

  it('ruleFormValuesOf：冷却换算成秒，启停与优先级照搬', () => {
    const values = ruleFormValuesOf(rule({ trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'delegate', payload: { prompt: '查天气' } } }));
    expect(values).toEqual({ triggerKind: 'schedule', actionKind: 'delegate', actionParam: '查天气', priority: 2, cooldownSec: 30, enabled: true });
  });
});

describe('旧定时规则判定', () => {
  it('只有 expr、没绑定定时任务的才算旧规则', () => {
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBe(true);
    expect(legacyScheduleExpr({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBe('0 8 * * *');
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *', jobId: 'job7' } })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: { expr: '0 8 * * *', jobIds: ['job7'] } })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'schedule', params: {} })).toBe(false);
    expect(isLegacyExprSchedule({ kind: 'keyword', params: { expr: 'x' } })).toBe(false);
    expect(legacyScheduleExpr({ kind: 'schedule', params: { jobId: 'job7' } })).toBeUndefined();
  });

  it('未绑定 = 规则闸不触发：旧版 {expr}、任务模型自拟的 {cron} 都算；绑了 jobId / jobIds / * 或什么都不带的不算', () => {
    expect(isUnboundSchedule({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBe(true);
    expect(isUnboundSchedule({ kind: 'schedule', params: { cron: '0 8 * * *' } })).toBe(true);
    expect(isUnboundSchedule({ kind: 'schedule', params: { jobId: 'job7' } })).toBe(false);
    expect(isUnboundSchedule({ kind: 'schedule', params: { jobIds: ['job7'], expr: '0 8 * * *' } })).toBe(false);
    expect(isUnboundSchedule({ kind: 'schedule', params: { jobId: '*' } })).toBe(false);
    expect(isUnboundSchedule({ kind: 'schedule', params: {} })).toBe(false);
    expect(isUnboundSchedule({ kind: 'keyword', params: { cron: 'x' } })).toBe(false);
  });

  it('提示文案：先说现在不会触发；旧版 {expr} 把表达式原样给出', () => {
    expect(UNBOUND_SCHEDULE_TITLE).toBe('这条规则没有绑定定时任务，现在不会触发，请重新选择');
    expect(unboundScheduleReason({ kind: 'schedule', params: { expr: '0 8 * * *' } })).toBe('它只记了 cron 表达式「0 8 * * *」（旧版表单写的），规则闸只认定时任务。');
    expect(unboundScheduleReason({ kind: 'schedule', params: { cron: '0 8 * * *' } })).toBe('它的触发参数里没有定时任务（jobId），规则闸不认。');
  });
});

describe('ruleWriteBody', () => {
  it('新建：source=user，写规范键，冷却换成毫秒', () => {
    expect(ruleWriteBody({ ...RULE_FORM_DEFAULTS, triggerKind: 'face', triggerParam: 'p_zs', actionKind: 'tool', actionParam: 'quick_time', cooldownSec: 5 })).toEqual({
      source: 'user',
      trigger: { kind: 'face', params: { personId: 'p_zs' } },
      action: { kind: 'tool', payload: { name: 'quick_time' } },
      priority: 3,
      cooldown_ms: 5_000,
      enabled: true,
    });
  });

  it('编辑旧定时规则：选了定时任务 → 写 jobId、清掉 expr；source 沿用；动作旧键一并改写', () => {
    const legacy = rule({ source: 'brain', enabled: false, trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'delegate', payload: { prompt: '查天气', mode: 'deep' } } });
    const body = ruleWriteBody({ ...ruleFormValuesOf(legacy), triggerParam: 'job7' }, legacy);
    expect(body.source).toBe('brain');
    expect(body.trigger).toEqual({ kind: 'schedule', params: { jobId: 'job7' } });
    expect(body.action).toEqual({ kind: 'delegate', payload: { request: '查天气', mode: 'deep' } });
    expect(isLegacyExprSchedule(body.trigger)).toBe(false);
  });

  it('编辑时换了类型：不带上一种类型的参数', () => {
    const legacy = rule({ trigger: { kind: 'schedule', params: { expr: '0 8 * * *' } }, action: { kind: 'tool', payload: { tool: 'old', args: { a: 1 } } } });
    const body = ruleWriteBody({ ...ruleFormValuesOf(legacy), triggerKind: 'keyword', triggerParam: '小助手', actionKind: 'speak', actionParam: '在' }, legacy);
    expect(body.trigger).toEqual({ kind: 'keyword', params: { keyword: '小助手' } });
    expect(body.action).toEqual({ kind: 'speak', payload: { text: '在' } });
  });
});
