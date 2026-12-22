import type { BrainTaskMessage, DelegationActionMessage, DelegationUpdateMessage, InteractionLane } from '@cpmo/protocol';
import { formatPhase } from '../../components/workspace/delegationMessages';
import type { Messages } from '../../i18n/messages';
import { actionChipText } from '../../store/delegationActions';

type Words = Messages['activity'];
interface Activity {
  label: string;
  ts: number;
  expiresAt?: number;
}

// 短动作留一会儿，避免一次快速调用在两帧之间消失。用事件时间，回灌不会重播旧动作。
function brief(label: string, ts: number) {
  return { label, ts, expiresAt: ts + 2500 };
}

function taskActivity(task: DelegationUpdateMessage, events: BrainTaskMessage[], words: Words): Activity {
  const { status, ts } = task;
  if (status === 'queued' || status === 'cancelling') return { label: words.process[status], ts };
  if (status !== 'running') return brief(words.process[status], ts);

  // 不把 content / note 作为文案，它们可能含参数、工具返回、用户原话或思考内容。
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    const { kind, progress, tool, ts } = event;
    if (kind === 'progress' && progress) {
      const label = formatPhase({ ...progress, note: undefined }, words);
      if (progress.parallel && progress.parallel.done >= progress.parallel.total) return brief(label, ts);
      return { label, ts };
    }
    if (kind === 'tool_call' || kind === 'tool_result') {
      // 部分结果帧只有 "[工具名] 返回值"；只认方括号内的工具标识。
      const name = tool?.name ?? (kind === 'tool_result' ? /^\[([\w.:-]+)\](?:\s|$)/.exec(event.content)?.[1] : undefined);
      const suffix = name ? words.progress.tool(name) : '';
      return kind === 'tool_call'
        ? { label: words.taskKinds.tool_call + suffix, ts }
        : brief(words.taskKinds.tool_result + suffix, ts);
    }
    if (kind === 'subagent') return { label: words.taskKinds.subagent, ts };
    if (kind === 'thinking' || kind === 'assistant') break;
  }
  return { label: words.process.running, ts: events.at(-1)?.ts ?? ts };
}

function actionLabel(item: DelegationActionMessage, words: Words): string {
  const { action, detail, count, delegationId, delegationIds } = item;
  if (action === 'new' && detail !== 'target_finished') return '已创建后台任务';
  return actionChipText({ action, detail, count, delegationId, delegationIds }, words.actions).label;
}

/** 桌宠自己持有和跟随主面板时都读同一组帧。一次只显示最近的一项，过期后回到仍在运行的任务。 */
export function selectOrbActivity(
  tasks: readonly DelegationUpdateMessage[],
  events: Record<string, BrainTaskMessage[]>,
  action: DelegationActionMessage | undefined,
  lane: InteractionLane | undefined,
  words: Words,
  now: number,
): Activity | undefined {
  let latest: Activity | undefined;
  if (action) {
    const item = brief(actionLabel(action, words), action.ts);
    if (item.expiresAt > now) latest = item;
  }
  for (const task of tasks) {
    let item = taskActivity(task, events[task.delegationId] ?? [], words);
    if (item.expiresAt !== undefined && item.expiresAt <= now) {
      if (task.status !== 'running') continue;
      item = { label: words.process.running, ts: item.ts };
    }
    if (!latest || item.ts > latest.ts) latest = item;
  }
  return latest ?? (lane === 'tool_call' ? { label: '正在调用工具', ts: now } : undefined);
}
