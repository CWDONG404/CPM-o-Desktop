/**
 * 自动化页（pages/RulesPage）规则表单的参数键口径：表单值 ⇄ 规则写入体（POST/PUT /api/v1/rules）。
 *
 * 规范键 = core rule-gate 真正读取的键（core plugins/rule-gate/params.ts 是事实源，这里是前端对照，两边测试各钉一份）：
 * - 触发 trigger.params：keyword → keyword；face → personId（从已注册人员里选）；schedule → jobId（从定时任务里选，
 *   不选 = 匹配全部定时任务）；event → topic；
 * - 动作 action.payload：speak → text；tool → name；delegate → request。
 * 旧键（10-16 前表单写错的 person / expr / event / tool / prompt）：后端兼容读取；本表单编辑时回填旧值、保存时清掉旧键
 * 改写规范键。
 * 定时规则绑的是哪些定时任务：scheduleRuleBinding 逐行镜像 @cpmo/protocol rule.ts 的同名判定（rule-gate 匹配用的那份；
 * admin-web 不对 protocol 做运行时依赖——protocol 出 CJS，vite 认不出具名导出，同 utils/promptLanguages；
 * test/schedule-rule-binding.test.tsx 逐条对照防漂移）。带了别的参数却没有 jobId 的（只有 expr 的旧规则、任务模型自拟的
 * {cron} 之类）= 未绑定、规则闸不触发，界面用 isUnboundSchedule 提示重新选择定时任务。
 */
import type { ScheduleRuleBinding } from '@cpmo/protocol';
import type { Rule, RuleWriteInput } from '../types/api';

export type TriggerKind = Rule['trigger']['kind'];
export type ActionKind = Rule['action']['kind'];

export const TRIGGER_LABELS: Record<TriggerKind, string> = { face: '人脸', keyword: '关键词', schedule: '定时', event: '事件' };
export const ACTION_LABELS: Record<ActionKind, string> = { tool: '调工具', speak: '直接开口', delegate: '发起后台任务' };

/** rule-gate 真正读取的键。 */
export const TRIGGER_PARAM_KEYS: Record<TriggerKind, string> = { keyword: 'keyword', face: 'personId', schedule: 'jobId', event: 'topic' };
export const ACTION_PAYLOAD_KEYS: Record<ActionKind, string> = { speak: 'text', tool: 'name', delegate: 'request' };
/** 10-16 前表单写错的旧键（后端只读兼容；保存时清掉）。 */
export const LEGACY_TRIGGER_PARAM_KEYS: Partial<Record<TriggerKind, string>> = { face: 'person', schedule: 'expr', event: 'event' };
export const LEGACY_ACTION_PAYLOAD_KEYS: Partial<Record<ActionKind, string>> = { tool: 'tool', delegate: 'prompt' };

/** 触发条件里「可以不填」的类型：定时不选 = 匹配全部定时任务。 */
export const OPTIONAL_TRIGGER_PARAM: ReadonlySet<TriggerKind> = new Set(['schedule']);

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

function without(source: Record<string, unknown> | undefined, keys: Array<string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...(source ?? {}) };
  for (const key of keys) if (key !== undefined) delete out[key];
  return out;
}

/**
 * 表单值 → trigger.params：写规范键、清掉同类型的旧键；空值不写（定时 = 匹配全部）。
 * previous 只在编辑且类型没变时传：保留表单不管的其它键（如 keywords 复数键）。
 */
export function buildTriggerParams(kind: TriggerKind, value: string | undefined, previous?: Record<string, unknown>): Record<string, unknown> {
  const params = without(previous, [TRIGGER_PARAM_KEYS[kind], LEGACY_TRIGGER_PARAM_KEYS[kind]]);
  if (nonEmpty(value)) params[TRIGGER_PARAM_KEYS[kind]] = value.trim();
  return params;
}

/** 表单值 → action.payload：写规范键、清掉同类型的旧键；previous（编辑且类型没变）里的其它字段保留（tool.args / delegate.mode）。 */
export function buildActionPayload(kind: ActionKind, value: string, previous?: Record<string, unknown>): Record<string, unknown> {
  const payload = without(previous, [ACTION_PAYLOAD_KEYS[kind], LEGACY_ACTION_PAYLOAD_KEYS[kind]]);
  payload[ACTION_PAYLOAD_KEYS[kind]] = value.trim();
  return payload;
}

/** 规则 → 表单里的触发参数（编辑回填）：规范键优先；event 的旧键本身就是 topic，照样回填；face 的旧键是姓名不是 id，不回填。 */
export function triggerParamValue(trigger: Rule['trigger']): string | undefined {
  const canonical = trigger.params[TRIGGER_PARAM_KEYS[trigger.kind]];
  if (nonEmpty(canonical)) return canonical;
  if (trigger.kind === 'event') {
    const legacy = trigger.params[LEGACY_TRIGGER_PARAM_KEYS.event as string];
    if (nonEmpty(legacy)) return legacy;
  }
  return undefined;
}

/** 规则 → 表单里的动作参数（编辑回填）：规范键优先，旧键兜读。 */
export function actionPayloadValue(action: Rule['action']): string | undefined {
  const canonical = action.payload[ACTION_PAYLOAD_KEYS[action.kind]];
  if (nonEmpty(canonical)) return canonical;
  const legacyKey = LEGACY_ACTION_PAYLOAD_KEYS[action.kind];
  const legacy = legacyKey !== undefined ? action.payload[legacyKey] : undefined;
  return nonEmpty(legacy) ? legacy : undefined;
}

/** schedule 规则绑定「全部定时任务」的 jobId 通配值（镜像 @cpmo/protocol SCHEDULE_RULE_ALL_JOBS）。 */
export const SCHEDULE_RULE_ALL_JOBS = '*';

/**
 * schedule 规则绑的是哪些定时任务——逐行镜像 @cpmo/protocol rule.ts 的 scheduleRuleBinding：
 * - params.jobId / params.jobIds（非空字符串）定向；其中有 '*' = 全部；
 * - 什么参数都没带（{}，空串 / 空数组 / null 视同没带）= 全部；
 * - 带了别的参数却没有 jobId（旧版表单写的 {expr}、任务模型自拟的 {cron}…）= 未绑定，规则闸不会触发。
 */
export function scheduleRuleBinding(params: Record<string, unknown>): ScheduleRuleBinding {
  const jobIds: string[] = [];
  const single = params.jobId;
  if (typeof single === 'string' && single !== '') jobIds.push(single);
  const many = params.jobIds;
  if (Array.isArray(many)) for (const item of many) if (typeof item === 'string' && item !== '') jobIds.push(item);
  if (jobIds.includes(SCHEDULE_RULE_ALL_JOBS)) return { kind: 'all' };
  if (jobIds.length > 0) return { kind: 'jobs', jobIds };
  const meaningful = Object.values(params).some(
    (value) => value !== undefined && value !== null && value !== '' && !(Array.isArray(value) && value.length === 0),
  );
  return meaningful ? { kind: 'unbound' } : { kind: 'all' };
}

/** 没绑定定时任务的定时规则（scheduleRuleBinding = unbound）：规则闸现在不会触发它，界面提示重新选择定时任务。 */
export function isUnboundSchedule(trigger: Rule['trigger']): boolean {
  return trigger.kind === 'schedule' && scheduleRuleBinding(trigger.params).kind === 'unbound';
}

/** 只写了旧键 expr、没绑定定时任务的定时规则（未绑定的一种：旧版表单写的）。 */
export function isLegacyExprSchedule(trigger: Rule['trigger']): boolean {
  return isUnboundSchedule(trigger) && nonEmpty(trigger.params[LEGACY_TRIGGER_PARAM_KEYS.schedule as string]);
}

/** 旧定时规则里记的 cron 表达式（提示里原样给出，方便对照选定时任务）。 */
export function legacyScheduleExpr(trigger: Rule['trigger']): string | undefined {
  const expr = trigger.params[LEGACY_TRIGGER_PARAM_KEYS.schedule as string];
  return isLegacyExprSchedule(trigger) && nonEmpty(expr) ? expr : undefined;
}

/**
 * 未绑定定时规则的提示（规则表标签旁的悬停说明 / 编辑抽屉顶部）：先说「现在不会触发」，再说为什么；
 * 只记了 cron 表达式的旧规则把表达式原样给出，方便对照选定时任务。
 */
export const UNBOUND_SCHEDULE_TITLE = '这条规则没有绑定定时任务，现在不会触发，请重新选择';

export function unboundScheduleReason(trigger: Rule['trigger']): string {
  const expr = legacyScheduleExpr(trigger);
  return expr !== undefined
    ? `它只记了 cron 表达式「${expr}」（旧版表单写的），规则闸只认定时任务。`
    : '它的触发参数里没有定时任务（jobId），规则闸不认。';
}

export interface RuleFormValues {
  triggerKind: TriggerKind;
  /** keyword 的词 / face 的 personId / schedule 的 jobId（可空）/ event 的 topic。 */
  triggerParam?: string;
  actionKind: ActionKind;
  actionParam: string;
  priority: number;
  cooldownSec: number;
  enabled: boolean;
}

export const RULE_FORM_DEFAULTS: RuleFormValues = { triggerKind: 'keyword', actionKind: 'speak', actionParam: '', priority: 3, cooldownSec: 60, enabled: true };

/** 规则 → 表单值（编辑回填）。 */
export function ruleFormValuesOf(rule: Rule): RuleFormValues {
  const triggerParam = triggerParamValue(rule.trigger);
  return {
    triggerKind: rule.trigger.kind,
    ...(triggerParam !== undefined ? { triggerParam } : {}),
    actionKind: rule.action.kind,
    actionParam: actionPayloadValue(rule.action) ?? '',
    priority: rule.priority,
    cooldownSec: Math.round(rule.cooldown_ms / 1000),
    enabled: rule.enabled,
  };
}

/** 表单值 → 规则写入体（新建：source=user；编辑：沿用原规则的 source 与表单不管的其它参数键）。 */
export function ruleWriteBody(values: RuleFormValues, editing?: Rule): RuleWriteInput {
  const sameTrigger = editing !== undefined && editing.trigger.kind === values.triggerKind;
  const sameAction = editing !== undefined && editing.action.kind === values.actionKind;
  return {
    source: editing?.source ?? 'user',
    trigger: { kind: values.triggerKind, params: buildTriggerParams(values.triggerKind, values.triggerParam, sameTrigger ? editing.trigger.params : undefined) },
    action: { kind: values.actionKind, payload: buildActionPayload(values.actionKind, values.actionParam, sameAction ? editing.action.payload : undefined) },
    priority: values.priority,
    cooldown_ms: Math.round(values.cooldownSec * 1000),
    enabled: values.enabled,
  };
}
