/**
 * 前台委派动作（delegation.action）的纯函数层：对话流里「已补充到任务「X」：…」「查询了任务「X」的进度」「已取消任务「X」」
 * 这类一行小标记的数据——实时帧并入、台账回灌重建、老会话按已有帧尽力重建、可不可以成行、连续同类合并、芯片文案。
 *
 * - 新服务端每次前台 delegate_task 调用落定都发一帧（core interaction-bridge/delegation-actions.ts），一调用一条；
 * - 老服务端录下的会话没有这一型：按「追加：/回答：」状态帧与任务过程里的 control 留痕（「前台查进度（…）：」
 *   「路由：查『X』的进度」「路由：取消『X』」「用户问进度，前台没查——…」）重建——只在本会话一条 delegation.action 都没有时才用，
 *   新会话不会两套并存；
 * - 新建任务不另出标记：它的过程组组头（落在委派那一刻、写着任务原话）就是标记；只有「原任务已在收尾、这句另开了新任务」出一条；
 * - 合并在过程组收纳之后做（组内中间消息不占流内位置，两条之间看得见的东西才算隔开）：相邻的同一任务查进度 / 没去查
 *   / 一字不差的补充合成一条「×N」，进度句取最新的。
 *
 * 单测：apps/admin-web/test/delegation-actions.test.ts
 */
import type {
  BrainTaskMessage,
  DelegationActionDetail,
  DelegationActionKind,
  DelegationActionMessage,
  DelegationUpdateMessage,
  WireEventRecord,
} from '@cpmo/protocol';
import type { ActivityAction } from './activity';
import type { FeedEntry } from './processGroups';

/** 实时 / 回灌保留的动作条数上限（尾部保留；与委派全历史同量级）。 */
export const DELEGATION_ACTIONS_MAX = 200;
/** 芯片里任务名最多几个字（全文在悬停提示里）。 */
export const ACTION_TITLE_DISPLAY_CHARS = 18;

const KINDS: ReadonlySet<string> = new Set<DelegationActionKind>(['new', 'append', 'answer', 'cancel', 'query', 'rejected', 'unqueried']);
const DETAILS: ReadonlySet<string> = new Set<DelegationActionDetail>([
  'over_cap',
  'target_finished',
  'target_stopped',
  'prompt_closed',
  'all',
  'follow_up',
  'already_stopping',
  'already_ended',
  'empty',
  'disabled',
  'backend_off',
  'reported',
]);

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** 一帧宽松解析（台账行 / 跟随帧）：action 不认识的整帧丢；其余字段类型不对的只丢那个字段。 */
export function normalizeDelegationAction(raw: unknown): DelegationActionMessage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.type !== 'delegation.action' || typeof value.action !== 'string' || !KINDS.has(value.action)) return undefined;
  if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return undefined;
  const ids = Array.isArray(value.delegationIds) ? value.delegationIds.filter((id): id is string => typeof id === 'string' && id !== '') : [];
  const toolCallId = str(value.toolCallId);
  const delegationId = str(value.delegationId);
  const title = str(value.title);
  const text = str(value.text);
  const reply = str(value.reply);
  return {
    type: 'delegation.action',
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    action: value.action as DelegationActionKind,
    ...(typeof value.detail === 'string' && DETAILS.has(value.detail) ? { detail: value.detail as DelegationActionDetail } : {}),
    ...(delegationId !== undefined ? { delegationId } : {}),
    ...(ids.length > 0 ? { delegationIds: ids } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(reply !== undefined ? { reply } : {}),
    ...(typeof value.count === 'number' && Number.isInteger(value.count) && value.count >= 0 ? { count: value.count } : {}),
    ts: value.ts,
  };
}

/** 并入一帧：同 toolCallId 的后到者覆盖（重连回灌 / 重放幂等），其余追加；时刻升序、尾部保留上限条。 */
export function mergeDelegationAction(list: readonly DelegationActionMessage[], message: DelegationActionMessage): DelegationActionMessage[] {
  const rest = message.toolCallId !== undefined ? list.filter((item) => item.toolCallId !== message.toolCallId) : [...list];
  rest.push(message);
  return rest.sort((a, b) => a.ts - b.ts).slice(-DELEGATION_ACTIONS_MAX);
}

/** 台账 delegation.action 行 → 动作列表（脏行跳过；同 toolCallId 后到者胜；时刻升序）。 */
export function rebuildDelegationActions(events: readonly WireEventRecord[]): DelegationActionMessage[] {
  let list: DelegationActionMessage[] = [];
  for (const record of events) {
    if (record.eventType !== 'delegation.action') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(record.eventJson);
    } catch {
      continue;
    }
    const action = normalizeDelegationAction(payload);
    if (action !== undefined) list = mergeDelegationAction(list, action);
  }
  return list;
}

// ─────────────────────────────────────────────────────────────
// 老会话：按已有帧重建（服务端还不发 delegation.action 时录下的会话）
// ─────────────────────────────────────────────────────────────

const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled']);
const QUERY_FORM = /^前台查进度（查询形态）：(.+)$/su;
const QUERY_ROUTED = /^前台查进度（路由判定）：(.+)$/su;
const ROUTE_QUERY = /^路由：查(?:『(.+?)』)?的进度——/u;
const ROUTE_CANCEL = /^路由：取消(?:『(.+?)』)?——/u;
const ROUTE_APPEND_REOPENED = /^路由：追加到(?:『(.+?)』)?——.*改为新建/su;
const UNQUERIED = /^用户问进度，前台没查——([^：]*)：(.+)$/su;
const STOPPED_COUNT = /已停止 (\d+) 个任务/u;

/** 进度句截掉路由判定理由（「…——查进度 / 催促（规则判定，把握 0.92）」）。 */
function withoutBasis(line: string): string {
  const index = line.lastIndexOf('——');
  return (index > 0 ? line.slice(0, index) : line).trim();
}

/** 一条 control 留痕 → 动作（认不出的返回 undefined）。 */
function actionOfControl(content: string): Omit<DelegationActionMessage, 'type' | 'ts'> | undefined {
  const text = content.trim();
  let match = QUERY_FORM.exec(text);
  if (match !== null) return { action: 'query', reply: match[1]!.trim() };
  match = QUERY_ROUTED.exec(text);
  if (match !== null) return { action: 'query', reply: withoutBasis(match[1]!) };
  match = ROUTE_QUERY.exec(text);
  if (match !== null) return { action: 'query', ...(match[1] !== undefined ? { title: match[1] } : {}) };
  match = ROUTE_CANCEL.exec(text);
  if (match !== null) {
    const title = match[1] !== undefined ? { title: match[1] } : {};
    if (text.includes('按接续要求另开新任务')) return { action: 'cancel', detail: 'follow_up', ...title };
    const stopped = STOPPED_COUNT.exec(text);
    const count = stopped !== null ? Number(stopped[1]) : 1;
    return count > 1 ? { action: 'cancel', detail: 'all', count, ...title } : { action: 'cancel', ...title };
  }
  match = ROUTE_APPEND_REOPENED.exec(text);
  if (match !== null) return { action: 'new', detail: 'target_finished', ...(match[1] !== undefined ? { title: match[1] } : {}) };
  match = UNQUERIED.exec(text);
  if (match !== null) return { action: 'unqueried', ...(match[1]!.startsWith('系统补报') ? { detail: 'reported' as const } : {}), reply: match[2]!.trim() };
  return undefined;
}

/**
 * 老会话的动作重建：
 * - 状态帧：同一任务首个非终态帧之后的「追加：<原话>」→ 补充、「回答：<原话>」→ 回答（首帧是任务原话，不算）；
 * - 任务过程的 control 留痕：查进度（查询形态 / 路由判定 / 更老的「路由：查『X』的进度」）、口头取消（含全部 / 停掉另开）、
 *   追加被拒另开、用户问进度前台没查；同一时刻同一句挂在几个任务上的（查询形态说到多个任务）合成一条。
 * 任务名取留痕里『…』括住的那段，没有就由渲染层按任务号补。
 */
export function legacyDelegationActions(
  delegationEvents: readonly DelegationUpdateMessage[],
  messagesByDelegation: Readonly<Record<string, readonly BrainTaskMessage[]>>,
): DelegationActionMessage[] {
  const out: DelegationActionMessage[] = [];
  const started = new Set<string>();
  for (const update of [...delegationEvents].sort((a, b) => a.ts - b.ts)) {
    if (TERMINAL.has(update.status)) continue;
    if (!started.has(update.delegationId)) {
      started.add(update.delegationId);
      continue;
    }
    const append = /^追加：(.+)$/su.exec(update.summary);
    const answer = append === null ? /^回答：(.+)$/su.exec(update.summary) : null;
    const text = (append ?? answer)?.[1]?.trim();
    if (text === undefined || text === '') continue;
    out.push({ type: 'delegation.action', action: append !== null ? 'append' : 'answer', delegationId: update.delegationId, text, ts: update.ts });
  }
  const byKey = new Map<string, DelegationActionMessage>();
  for (const [delegationId, messages] of Object.entries(messagesByDelegation)) {
    for (const message of messages) {
      if (message.kind !== 'control') continue;
      const parsed = actionOfControl(message.content);
      if (parsed === undefined) continue;
      const key = `${message.ts}|${message.content}`;
      const seen = byKey.get(key);
      if (seen !== undefined) {
        // 同一句挂在几个任务上（查询形态说到多个任务）：合成一条，按涉及的任务数说
        const ids = [...new Set([...(seen.delegationIds ?? []), delegationId])];
        const merged: DelegationActionMessage = { ...seen, delegationIds: ids, count: ids.length };
        delete merged.delegationId;
        byKey.set(key, merged);
        continue;
      }
      byKey.set(key, { type: 'delegation.action', ...parsed, delegationId, delegationIds: [delegationId], ...(parsed.action === 'query' ? { count: 1 } : {}), ts: message.ts });
    }
  }
  return [...out, ...byKey.values()].sort((a, b) => a.ts - b.ts).slice(-DELEGATION_ACTIONS_MAX);
}

/** 本会话的动作：有 delegation.action 帧就只用它们（新服务端每次调用都发）；一条都没有 → 老会话，按已有帧重建。 */
export function effectiveDelegationActions(
  actions: readonly DelegationActionMessage[],
  delegationEvents: readonly DelegationUpdateMessage[],
  messagesByDelegation: Readonly<Record<string, readonly BrainTaskMessage[]>>,
): DelegationActionMessage[] {
  return actions.length > 0 ? [...actions] : legacyDelegationActions(delegationEvents, messagesByDelegation);
}

// ─────────────────────────────────────────────────────────────
// 成行 / 合并 / 文案
// ─────────────────────────────────────────────────────────────

/** 要不要在对话流里成行：新建任务由过程组组头表示（只有「原任务已在收尾、另开新任务」成行）；认不出的类别不成行。 */
export function isActionMarker(action: Pick<DelegationActionMessage, 'action' | 'detail'>): boolean {
  if (!KINDS.has(action.action)) return false;
  return action.action !== 'new' || action.detail === 'target_finished';
}

/** 合并键：相邻两条同键才合并（同一任务的查进度 / 没去查、一字不差的补充 / 回答）；其余各自成行。 */
export function actionMergeKey(item: Pick<ActivityAction, 'action' | 'delegationId' | 'delegationIds' | 'text'>): string | undefined {
  const ids = [...new Set([...(item.delegationIds ?? []), ...(item.delegationId !== undefined ? [item.delegationId] : [])])].sort().join(',');
  if (item.action === 'query' || item.action === 'unqueried') return `${item.action}|${ids}`;
  if ((item.action === 'append' || item.action === 'answer') && item.text !== undefined) return `${item.action}|${ids}|${item.text}`;
  return undefined;
}

/**
 * 过程组收纳之后合并相邻的同类动作（降噪：前台连着查了三遍同一个任务 → 一条「×3」，进度句取最新）。
 * 中间只要隔着任何看得见的条目（话语、别的标记、过程组、时间分隔线）就不合并。
 */
export function mergeActionRuns(entries: readonly FeedEntry[]): FeedEntry[] {
  const out: FeedEntry[] = [];
  for (const entry of entries) {
    const prev = out[out.length - 1];
    if (entry.kind === 'action' && prev !== undefined && prev.kind === 'action') {
      const key = actionMergeKey(entry);
      if (key !== undefined && key === actionMergeKey(prev)) {
        out[out.length - 1] = { ...prev, repeat: (prev.repeat ?? 1) + (entry.repeat ?? 1), ...(entry.reply !== undefined ? { reply: entry.reply } : {}), endTs: entry.endTs ?? entry.ts };
        continue;
      }
    }
    out.push(entry);
  }
  return out;
}

/** 芯片文案所需的文案包切片（activity.actions）。 */
export interface ActionWords {
  append(task?: string, text?: string): string;
  appendOverCap(task?: string, text?: string): string;
  answer(task?: string, text?: string): string;
  newAfterFinished(task?: string): string;
  cancel(task?: string): string;
  cancelAll(n: number): string;
  cancelFollowUp(task?: string): string;
  cancelPending(task?: string): string;
  cancelEnded(task?: string): string;
  query(task?: string): string;
  queryMany(n: number): string;
  queryNone: string;
  unqueried: string;
  unqueriedReported: string;
  rejected: { empty: string; disabled: string; backendOff: string; targetStopped(task?: string): string; promptClosed: string; generic: string };
}

/** 任务名截到芯片放得下（按码点；全文在悬停提示里）。 */
export function shortActionTitle(title: string | undefined, max = ACTION_TITLE_DISPLAY_CHARS): string | undefined {
  if (title === undefined) return undefined;
  const flat = title.replace(/\s+/g, ' ').trim();
  if (flat === '') return undefined;
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * 一条动作的芯片文案：label = 一句人话（任务名截到 titleChars 字，缺省 ACTION_TITLE_DISPLAY_CHARS；悬停全文传 Infinity）；
 * reply = 弱化显示的进度句（查进度 / 没去查时才有）。titleOf：帧里没带任务原话时按任务号补（老会话）。
 */
export function actionChipText(
  item: Pick<ActivityAction, 'action' | 'detail' | 'delegationId' | 'delegationIds' | 'title' | 'text' | 'reply' | 'count'>,
  words: ActionWords,
  titleOf?: (delegationId: string) => string | undefined,
  titleChars: number = ACTION_TITLE_DISPLAY_CHARS,
): { label: string; reply?: string } {
  const task = shortActionTitle(item.title ?? (item.delegationId !== undefined ? titleOf?.(item.delegationId) : undefined), titleChars);
  const count = item.count ?? item.delegationIds?.length ?? (item.delegationId !== undefined ? 1 : 0);
  const withReply = (label: string): { label: string; reply?: string } => (item.reply !== undefined && item.reply !== '' ? { label, reply: item.reply } : { label });
  switch (item.action) {
    case 'append':
      return { label: item.detail === 'over_cap' ? words.appendOverCap(task, item.text) : words.append(task, item.text) };
    case 'answer':
      return { label: words.answer(task, item.text) };
    case 'new':
      return { label: words.newAfterFinished(task) };
    case 'cancel':
      if (item.detail === 'all') return { label: words.cancelAll(Math.max(count, 2)) };
      if (item.detail === 'follow_up') return { label: words.cancelFollowUp(task) };
      if (item.detail === 'already_stopping') return { label: words.cancelPending(task) };
      if (item.detail === 'already_ended') return { label: words.cancelEnded(task) };
      return { label: words.cancel(task) };
    case 'query':
      if (item.delegationId !== undefined || count === 1) return withReply(words.query(task));
      if (count > 1) return withReply(words.queryMany(count));
      return { label: words.queryNone };
    case 'unqueried':
      return withReply(item.detail === 'reported' ? words.unqueriedReported : words.unqueried);
    case 'rejected':
      if (item.detail === 'empty') return { label: words.rejected.empty };
      if (item.detail === 'disabled') return { label: words.rejected.disabled };
      if (item.detail === 'backend_off') return { label: words.rejected.backendOff };
      if (item.detail === 'target_stopped') return { label: words.rejected.targetStopped(task) };
      if (item.detail === 'prompt_closed') return { label: words.rejected.promptClosed };
      return { label: words.rejected.generic };
  }
}
