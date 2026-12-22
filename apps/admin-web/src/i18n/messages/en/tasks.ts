/** "tasks" surface strings (must mirror zh-CN/tasks.ts): the Tasks page and the task grouping helpers. */
import type { tasks as zh } from '../zh-CN/tasks';
import type { Shape } from '../zh-CN';

export const tasks: Shape<typeof zh> = {
  description: 'What the background did for you, grouped by session',
  listTitle: 'the task list',
  tabs: {
    background: 'Background tasks',
    todo: 'To-do',
    cron: 'Scheduled',
  },
  filters: {
    bySession: 'By session',
    active: (n: number): string => (n > 0 ? `In progress ${n}` : 'In progress'),
    failed: (n: number): string => (n > 0 ? `Failed ${n}` : 'Failed'),
    activeHint: 'Tasks in progress always stay in the list (they are never dropped from memory), so this count is complete',
    failedHintAll: 'You have reached the earliest task, so this count is complete',
    failedHintPartial: 'Counts loaded tasks only; for earlier failed tasks use “Load earlier tasks” at the bottom of the list',
  },
  row: {
    pendingSends: (n: number): string => `Follow-ups ${n}`,
    openPipes: (n: number): string => `Pipes ${n}`,
    ago: (seconds: number): string => ` (${seconds}s ago)`,
  },
  group: {
    currentTag: 'Current session',
    continuingTag: 'Session ended · still running',
    backToSession: 'Back to session',
    replay: 'Replay',
    sessionFallback: (id: string): string => `Session ${id}`,
    continued: 'you chose “let the background finish”',
    doneAfterEnd: (n: number): string => `${n} more finished after the session ended`,
    cron: {
      title: 'Scheduled tasks',
      meta: 'Started automatically on schedule · not part of any voice session',
    },
    orphan: {
      title: 'Automation / external API',
      meta: 'Not part of any voice session',
    },
  },
  empty: {
    active: 'Nothing is running right now.',
    failedAll: 'No failed tasks.',
    failedLoaded: 'None of the loaded tasks failed.',
    none: 'No background tasks yet — ask the assistant to take on something heavier in a conversation and they will show up here.',
  },
  attention: {
    title: 'Worth a look',
    failed: (reason: string): string => `didn’t go through: ${reason}`,
    unknownReason: 'reason unknown',
  },
  ledger: {
    loaded: (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'} loaded`,
    total: (n: number): string => `${n} ${n === 1 ? 'task' : 'tasks'} in total`,
    hint: 'The list starts with the tasks held in memory: the ones in progress, the ones in open sessions, plus the 200 most recent conversation tasks and the 200 most recent tasks started by a schedule, a rule or the external API (subtasks follow their parent, ordered by last activity; right after a restart it is the 200 most recent rows). Earlier ones are still in the local database (brain_tasks) — use “Load earlier tasks” at the bottom of the list. The count covers loaded top-level tasks only; subtasks are folded under their parent',
  },
  earlier: {
    button: 'Load earlier tasks',
    loading: 'Looking further back…',
    noneNew: 'Nothing new this time — click again to keep going further back',
    added: (n: number): string => `Found ${n} earlier ${n === 1 ? 'task' : 'tasks'} and merged them into the groups above`,
    addedWithFailed: (n: number, failed: number): string => `Found ${n} earlier ${n === 1 ? 'task' : 'tasks'} (${failed} of them failed) and merged them into the groups above`,
    pending: 'Earlier tasks are still in the local database',
    exhausted: 'You have reached the earliest task — this list is everything there is',
    scopeNote: 'Grouping, filters and counts only cover what is loaded',
    note: (lead: string, tail: string): string => `${lead}. ${tail}`,
    loadFailed: (reason: string): string => `Couldn’t load earlier tasks: ${reason}`,
  },
};
