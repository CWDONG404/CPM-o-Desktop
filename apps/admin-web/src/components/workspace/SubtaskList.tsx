/**
 * 子任务实时态列表（任务详情页「子任务」面板）：后台用 run_subtask 并发 fan-out 的子智能体，
 * 每个一行——运行中 / 排队 / 完成 / 失败 / 已停止 / 正在停止，带各自的实时进度（第几步、在哪个工具、已耗时）
 * 与「停止这个子任务」按钮（只停这一个，父任务和其他子任务继续）。
 *
 * 纯展示件（不自持路由 / mutation）：onOpen / onStop 由容器注入，便于 renderToStaticMarkup 单测。
 * 实时态跟随现有任务轮询（useTaskList 5s + 管理 WS delegation.event 失效重拉），不新造推送。
 * 单测：apps/admin-web/test/subtask-list-render.test.tsx
 */
import { StopOutlined } from '@ant-design/icons';
import { Button, Popconfirm } from 'antd';
import { formatProgress } from './delegationMessages';
import { StoppingButton, TaskStopNote } from './TaskStopParts';
import { useCancellingSlow } from '../../hooks/useTaskStop';
import { ACTIVE_TASK_STATUSES, SETTLED_TASK_STATUSES } from '../../store/taskGroups';
import { useMessages } from '../../i18n/messages';
import type { TaskStatus, TaskSummary } from '../../types/api';
import { ACCENT_SOFT_BG, BORDER_SUBTLE, STATUS_CRITICAL, STATUS_CRITICAL_FILL, STATUS_WARNING_FILL, TEXT_SECONDARY } from '../../theme/tokens';

const ACTIVE = ACTIVE_TASK_STATUSES;
const SETTLED = SETTLED_TASK_STATUSES;

/** 状态点色（与任务列表 STATUS_DOT 同一视觉语言：进行中琥珀、完成蓝、失败红、排队/终止灰）。 */
const STATUS_DOT: Record<TaskStatus, string> = {
  pending: '#8a8a8a',
  running: STATUS_WARNING_FILL,
  waiting_tool: STATUS_WARNING_FILL,
  paused: STATUS_WARNING_FILL,
  cancelling: STATUS_WARNING_FILL,
  done: '#0072b2',
  failed: STATUS_CRITICAL_FILL,
  cancelled: '#8a8a8a',
  destroyed: '#8a8a8a',
};
/** 状态文案（cancelling 走 i18n chat.taskStop.cancelling；见 SubtaskRow 里的 statusText）。与任务页 STATUS_TEXT 同口径。 */
const STATUS_TEXT: Record<Exclude<TaskStatus, 'cancelling'>, string> = {
  pending: '排队中',
  running: '推理中',
  waiting_tool: '工具执行中',
  paused: '已暂停',
  done: '已完成',
  failed: '失败',
  cancelled: '已停止',
  destroyed: '已销毁',
};

export interface SubtaskRowProps {
  task: TaskSummary;
  /** 点行进子任务详情。 */
  onOpen(childId: string): void;
  /** 停这一个子任务（父任务 / 兄弟子任务不受影响）。 */
  onStop(childId: string): void;
  /** 本行停止请求进行中（按钮转圈）。 */
  stopping?: boolean;
}

function SubtaskRow({ task, onOpen, onStop, stopping = false }: SubtaskRowProps) {
  const words = useMessages();
  const sub = words.chat.subtasks;
  const stopWords = words.chat.taskStop;
  const active = ACTIVE.includes(task.status);
  const cancelling = task.status === 'cancelling';
  const live = active || cancelling;
  const slow = useCancellingSlow(task.id, cancelling, task.updatedAt);
  const statusText = task.status === 'cancelling' ? stopWords.cancelling : STATUS_TEXT[task.status];
  // 副行：进行中给实时进度（第几步·在哪个工具·已耗时），已完成给结论摘要，失败给原因；都没有时给占位
  const secondary = active
    ? task.lastProgress !== undefined
      ? formatProgress(task.lastProgress, words.activity)
      : task.lastMessage !== undefined
        ? task.lastMessage.slice(0, 80)
        : sub.awaitingProgress
    : task.status === 'done' && task.result !== undefined
      ? task.result.slice(0, 80)
      : task.error !== undefined
        ? task.error
        : undefined;
  const secondaryColor = task.status === 'failed' ? STATUS_CRITICAL : TEXT_SECONDARY;

  return (
    <div
      role="link"
      tabIndex={0}
      onClick={() => onOpen(task.id)}
      onKeyDown={(event) => {
        if (event.key === 'Enter') onOpen(task.id);
      }}
      style={{
        display: 'grid',
        gridTemplateColumns: '8px 1fr auto',
        gap: 8,
        alignItems: 'start',
        padding: '8px 0',
        borderTop: `1px solid ${BORDER_SUBTLE}`,
        cursor: 'pointer',
        fontSize: 12.5,
        background: live ? ACCENT_SOFT_BG : 'transparent',
      }}
    >
      <span style={{ width: 8, height: 8, borderRadius: '50%', background: STATUS_DOT[task.status], marginTop: 5 }} />
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={task.request}>
          {task.request}
        </div>
        {/* 单行副信息（与任务页 TaskRow 同口径）：状态词 + 实时进度 / 结论 / 错误；步数不再并列（进度里已含「第 X/Y 轮」，避免重复堆砌）。 */}
        <div style={{ fontSize: 11, color: secondaryColor, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {statusText}
          {secondary !== undefined && secondary !== '' && ` · ${secondary}`}
        </div>
        <TaskStopNote cancelReason={task.cancelReason} slow={slow} style={{ display: 'block' }} />
      </div>
      <span style={{ display: 'flex', justifyContent: 'flex-end', minWidth: 28 }} onClick={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
        {active ? (
          <Popconfirm
            title={sub.stopConfirmTitle}
            description={sub.stopConfirmDetail}
            okText={stopWords.stop}
            okButtonProps={{ danger: true }}
            onConfirm={() => onStop(task.id)}
          >
            <Button size="small" type="text" danger icon={<StopOutlined />} loading={stopping} aria-label={sub.stopAria(task.request)} />
          </Popconfirm>
        ) : cancelling ? (
          <StoppingButton compact />
        ) : null}
      </span>
    </div>
  );
}

export interface SubtaskListProps {
  subtasks: TaskSummary[];
  onOpen(childId: string): void;
  onStop(childId: string): void;
  /** 正在停止的子任务 id（该行按钮转圈）。 */
  stoppingId?: string;
}

/** 终态子任务数（count 的分子：k/N 里的 k；cancelling 不算——还在停）。 */
export function settledSubtaskCount(subtasks: readonly TaskSummary[]): number {
  return subtasks.filter((task) => SETTLED.includes(task.status)).length;
}

/** 在跑的子任务数（面板标题「N 在跑」用；不含 cancelling）。 */
export function runningSubtaskCount(subtasks: readonly TaskSummary[]): number {
  return subtasks.filter((task) => ACTIVE.includes(task.status)).length;
}

export function SubtaskList({ subtasks, onOpen, onStop, stoppingId }: SubtaskListProps) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {subtasks.map((task) => (
        <SubtaskRow key={task.id} task={task} onOpen={onOpen} onStop={onStop} stopping={stoppingId === task.id} />
      ))}
    </div>
  );
}
