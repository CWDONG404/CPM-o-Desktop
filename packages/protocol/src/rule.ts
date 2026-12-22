/**
 * 规则闸规则 schema（architecture.md §4，存 rules 表，热更新）。
 */
import { z } from 'zod';

export const ruleSourceSchema = z.enum(['user', 'brain']);
export type RuleSource = z.infer<typeof ruleSourceSchema>;

export const ruleTriggerKindSchema = z.enum(['face', 'keyword', 'schedule', 'event']);
export type RuleTriggerKind = z.infer<typeof ruleTriggerKindSchema>;

export const ruleActionKindSchema = z.enum(['tool', 'speak', 'delegate']);
export type RuleActionKind = z.infer<typeof ruleActionKindSchema>;

export const ruleTriggerSchema = z.object({
  kind: ruleTriggerKindSchema,
  params: z.record(z.unknown()),
});
export type RuleTrigger = z.infer<typeof ruleTriggerSchema>;

export const ruleActionSchema = z.object({
  kind: ruleActionKindSchema,
  payload: z.record(z.unknown()),
});
export type RuleAction = z.infer<typeof ruleActionSchema>;

export const ruleSchema = z.object({
  id: z.string().min(1),
  source: ruleSourceSchema,
  trigger: ruleTriggerSchema,
  action: ruleActionSchema,
  priority: z.number().int().min(0),
  cooldown_ms: z.number().int().nonnegative(),
  enabled: z.boolean(),
});
export type Rule = z.infer<typeof ruleSchema>;

/** 管理面写入形态：id 可缺省（POST 时服务端生成 rule_xxxxxxxx）。 */
export const ruleWriteSchema = ruleSchema.partial({ id: true });
export type RuleWriteInput = z.input<typeof ruleWriteSchema>;

/** schedule 规则绑定「全部定时任务」的 jobId 通配值。 */
export const SCHEDULE_RULE_ALL_JOBS = '*';

/**
 * schedule 规则绑的是哪些定时任务（rule-gate 匹配与规则页展示共用这一份判定）：
 * - params.jobId / params.jobIds（非空字符串）定向；其中有 '*' = 全部；
 * - 什么参数都没带（{}，空串 / 空数组 / null 视同没带）= 全部（老口径「缺省匹配全部定时事件」）；
 * - 带了别的参数却没有 jobId（旧版规则页写的 {expr}、模型自拟的 {cron}…）= 未绑定，不匹配任何定时任务——
 *   以前这类规则会被当成「缺省」，任何一个定时任务到点都触发。
 */
export type ScheduleRuleBinding = { kind: 'all' } | { kind: 'jobs'; jobIds: string[] } | { kind: 'unbound' };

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
