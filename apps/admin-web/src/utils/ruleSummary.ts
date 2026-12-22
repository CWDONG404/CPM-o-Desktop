/**
 * 自动化页规则表「规则」列的一行人话摘要（pages/RuleTable）：触发内容 → 动作内容，规则 id 降为下面一行小号灰字。
 * 触发 / 动作的类型在旁边两列，这里只写内容——
 * - 关键词：听到的词（加引号，多个用列表连接；keyword + keywords 都认，与 core rule-gate paramCandidates 同口径）；
 * - 人脸：认出谁（personId → 人脸库里的名字；没指定或通配 * = 任何已注册的人；旧键 person 本身就是名字）；
 * - 定时：绑的定时任务（jobId → 提示词开头；全部 / 未绑定按 scheduleRuleBinding 判；只记了 cron 的旧规则写出表达式）；
 * - 事件：topic；
 * - 动作：要说的话（加引号）/ 工具名 / 后台任务提示词。参数读取复用 utils/ruleParams（规范键优先、旧键兜读）。
 * 文案全在 i18n automation.ruleSummary；这里只拼结构。
 */
import type { Messages } from '../i18n/messages';
import type { Rule } from '../types/api';
import { actionPayloadValue, legacyScheduleExpr, scheduleRuleBinding, triggerParamValue } from './ruleParams';

export type RuleSummaryWords = Messages['automation']['ruleSummary'];

/** 名字查表：人脸 personId → 姓名、定时任务 id → 提示词开头；接口没回来时缺省，摘要退回显示原始 id。 */
export interface RuleSummaryLookups {
  persons?: ReadonlyMap<string, string>;
  jobs?: ReadonlyMap<string, string>;
}

export interface RuleSummary {
  trigger: string;
  action: string;
}

/** 定时任务提示词在摘要里最多露几个字（后面还要留位置给动作）。 */
export const SCHEDULE_PROMPT_PREVIEW_CHARS = 12;
const WILDCARD = '*';

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim() !== '';

/** 单数键 + 复数键（数组）合并、去空白、去重。 */
function candidates(params: Record<string, unknown>, singular: string, plural: string): string[] {
  const out: string[] = [];
  const push = (value: unknown): void => {
    if (nonEmpty(value) && !out.includes(value.trim())) out.push(value.trim());
  };
  push(params[singular]);
  const many = params[plural];
  if (Array.isArray(many)) many.forEach(push);
  return out;
}

/** 定时任务列表 → id → 提示词开头（超长截断加省略号，截断处的标点不留）。 */
export function schedulePromptPreviews(jobs: ReadonlyArray<{ id: string; prompt: string }>): Map<string, string> {
  return new Map(
    jobs.map((job) => {
      const prompt = job.prompt.trim().replace(/\s+/g, ' ');
      const chars = Array.from(prompt);
      if (chars.length <= SCHEDULE_PROMPT_PREVIEW_CHARS) return [job.id, prompt];
      // 截断处的标点 / 空白去掉再接省略号（不出「待办，…」）
      return [job.id, `${chars.slice(0, SCHEDULE_PROMPT_PREVIEW_CHARS).join('').replace(/[\s\p{P}]+$/u, '')}…`];
    }),
  );
}

/** 触发内容。 */
export function ruleTriggerSummary(trigger: Rule['trigger'], words: RuleSummaryWords, lookups: RuleSummaryLookups = {}): string {
  const params = trigger.params;
  switch (trigger.kind) {
    case 'keyword': {
      const keywords = candidates(params, 'keyword', 'keywords');
      return keywords.length > 0 ? words.list(keywords.map((keyword) => words.quote(keyword))) : words.notSet;
    }
    case 'face': {
      const legacy = params.person;
      const people = [...candidates(params, 'personId', 'personIds'), ...(nonEmpty(legacy) ? [legacy.trim()] : [])];
      if (people.length === 0 || people.includes(WILDCARD)) return words.anyPerson;
      return words.list(people.map((person) => lookups.persons?.get(person) ?? person));
    }
    case 'schedule': {
      const binding = scheduleRuleBinding(params);
      if (binding.kind === 'all') return words.allSchedules;
      if (binding.kind === 'jobs') return words.list(binding.jobIds.map((id) => lookups.jobs?.get(id) ?? id));
      const expr = legacyScheduleExpr(trigger) ?? (nonEmpty(params.cron) ? params.cron.trim() : undefined);
      return expr !== undefined ? words.cronExpr(expr) : words.unboundSchedule;
    }
    case 'event':
      return triggerParamValue(trigger) ?? words.notSet;
  }
}

/** 动作内容：要说的话加引号；工具名、后台任务提示词原样。 */
export function ruleActionSummary(action: Rule['action'], words: RuleSummaryWords): string {
  const value = actionPayloadValue(action)?.trim().replace(/\s+/g, ' ');
  if (value === undefined || value === '') return words.notSet;
  return action.kind === 'speak' ? words.quote(value) : value;
}

export function ruleSummary(rule: Pick<Rule, 'trigger' | 'action'>, words: RuleSummaryWords, lookups: RuleSummaryLookups = {}): RuleSummary {
  return { trigger: ruleTriggerSummary(rule.trigger, words, lookups), action: ruleActionSummary(rule.action, words) };
}
