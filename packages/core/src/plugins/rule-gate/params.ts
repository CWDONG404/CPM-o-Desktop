/**
 * 规则参数的读取口径（rule-gate G2 匹配 / G3 执行的唯一事实源）+ 旧键兼容。
 *
 * 规范键（admin-web 自动化页的新建规则表单 10-16 起照此写入）：
 * - trigger.params：keyword → keyword / keywords；face → personId / personIds（'*' 通配）；
 *   schedule → jobId / jobIds（'*' 或什么参数都不带 = 全部定时任务；判定是 @cpmo/protocol scheduleRuleBinding）；event → topic；
 * - action.payload：speak → text；tool → name（+ args）；delegate → request（+ mode）。
 *
 * 旧键（10-16 前表单写错了键，存量规则按原意兼容读取，不迁移数据；规范键在时规范键优先）：
 * - face.person：表单当时填的是人脸库姓名，按 personName / personId 全等匹配
 *   （修前读不到 personId = 无候选 = 任意已注册的人都触发）；
 * - event.event → topic（修前读不到 topic，这类规则从不触发）；
 * - tool.tool → name、delegate.prompt → request（修前 payload 校验失败，动作一律 failed）；
 * - schedule.expr：cron 表达式在规则侧对应不到具体定时任务 = **未绑定、不触发**（10-16 拍板：定时任务现在到点真的由任务模型执行，
 *   旧规则的委派动作又能跑了，再按「匹配全部」会让任何一个定时任务到点都多发一个后台任务）；
 *   isLegacyExprSchedule 供管理面提示用户重新选择定时任务。
 */
import { scheduleRuleBinding, type Rule } from '@cpmo/protocol';

/** 各触发类型的旧参数键（只读兼容）。 */
export const LEGACY_TRIGGER_PARAM_KEYS = { face: 'person', event: 'event', schedule: 'expr' } as const;
/** 各动作类型的旧载荷键（只读兼容）。 */
export const LEGACY_ACTION_PAYLOAD_KEYS = { tool: 'tool', delegate: 'prompt' } as const;

const nonEmptyString = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** trigger.params 里取字符串候选集：单数键 + 复数键（数组）合并。 */
export function paramCandidates(params: Record<string, unknown>, singular: string, plural: string): string[] {
  const out: string[] = [];
  const single = params[singular];
  if (nonEmptyString(single)) out.push(single);
  const many = params[plural];
  if (Array.isArray(many)) {
    for (const item of many) if (nonEmptyString(item)) out.push(item);
  }
  return out;
}

/**
 * face 规则是否命中这个人：规范键 personId / personIds（'*' 通配）+ 旧键 person（姓名或 id）；
 * 两边都没有候选 = 任意已注册的人。
 */
export function faceRuleMatches(params: Record<string, unknown>, personId: string, personName?: string): boolean {
  const ids = paramCandidates(params, 'personId', 'personIds');
  const legacyValue = params[LEGACY_TRIGGER_PARAM_KEYS.face];
  const legacy = nonEmptyString(legacyValue) ? [legacyValue] : [];
  if (ids.length === 0 && legacy.length === 0) return true;
  if (ids.includes('*') || ids.includes(personId)) return true;
  if (legacy.includes('*') || legacy.includes(personId)) return true;
  return personName !== undefined && legacy.includes(personName);
}

/** event 规则匹配的总线 topic：规范键 topic，旧键 event 兜读；都没有 = 规则无效（不匹配）。 */
export function eventRuleTopic(params: Record<string, unknown>): string | undefined {
  if (nonEmptyString(params.topic)) return params.topic;
  const legacy = params[LEGACY_TRIGGER_PARAM_KEYS.event];
  return nonEmptyString(legacy) ? legacy : undefined;
}

/**
 * 只写了旧键 expr、没绑定定时任务的 schedule 规则（scheduleRuleBinding = unbound）：规则闸不触发它，
 * 「未绑定」trace 里标出来，管理面提示重新选择定时任务。带了 jobId / jobIds 的不算（按绑定的定时任务照常匹配）。
 */
export function isLegacyExprSchedule(trigger: Rule['trigger']): boolean {
  return (
    trigger.kind === 'schedule' &&
    nonEmptyString(trigger.params[LEGACY_TRIGGER_PARAM_KEYS.schedule]) &&
    scheduleRuleBinding(trigger.params).kind === 'unbound'
  );
}

/** action.payload 规范化：旧键补成规范键（规范键已有值时不覆盖），其余字段原样保留（tool.args / delegate.mode）。 */
export function normalizeActionPayload(action: Rule['action']): Record<string, unknown> {
  const payload = action.payload;
  if (action.kind === 'tool') {
    const legacy = payload[LEGACY_ACTION_PAYLOAD_KEYS.tool];
    if (!nonEmptyString(payload.name) && nonEmptyString(legacy)) return { ...payload, name: legacy };
  }
  if (action.kind === 'delegate') {
    const legacy = payload[LEGACY_ACTION_PAYLOAD_KEYS.delegate];
    if (!nonEmptyString(payload.request) && nonEmptyString(legacy)) return { ...payload, request: legacy };
  }
  return payload;
}
