/**
 * 回放页任务过程（按任务分组）：
 * - TaskProcess：一个任务的过程——进度、工具调用 / 结果、卡片、思考（折叠）、子 Agent 输出、提问 / 回答……
 *   逐条「时刻 · 类别徽标 · 正文」，与任务页输出流 / 活动流同一套渲染件（TaskEventView）；归属本任务的
 *   show_card 卡片与大段内容块按时刻穿插；末尾接结论或失败原因；过程很长时分批渲染；
 * - 子任务（编排线 run_subtask 派出）折叠在父任务的过程末尾：「子任务 k/N」一组，每个可再展开看它自己的过程；
 * - ReplayTaskList：本会话后台任务清单（只列顶层任务），每行可展开看过程，另有「打开任务页」入口。
 */
import { useState } from 'react';
import { DownOutlined, RightOutlined, UpOutlined } from '@ant-design/icons';
import { Button, Tooltip, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { formatDurationShort } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import type { BrainTaskMessage } from '@cpmo/protocol';
import type { ReplayTask, ReplayTaskArtifact } from '../../store/replayData';
import { CollapsibleText } from '../CollapsibleText';
import { CardRenderer } from '../workspace/CardRenderer';
import { ContentBlockRenderer } from '../workspace/ContentBlockRenderer';
import { TaskEventBody, TaskEventKindPill } from '../workspace/TaskEventView';
import { TaskStopNote } from '../workspace/TaskStopParts';
import { stopNoteParts } from '../../store/taskStop';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_CRITICAL_FILL, STATUS_OK, STATUS_WARNING_FILL, TEXT_SECONDARY, statusTint } from '../../theme/tokens';

/** 过程分批渲染：每批条数。 */
export const TASK_PROCESS_BATCH = 100;

const clock = (ts: number): string => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

function ProcessRow({ ts, pill, children }: { ts?: number; pill: React.ReactNode; children: React.ReactNode }) {
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', lineHeight: 1.5 }}>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, width: 56, flex: 'none', paddingTop: 2 }}>{ts !== undefined ? clock(ts) : ''}</span>
      <span style={{ marginTop: 1, display: 'inline-flex', flex: 'none' }}>{pill}</span>
      <div style={{ flex: 1, minWidth: 0 }}>{children}</div>
    </div>
  );
}

/**
 * 事件与展示产物按时刻穿插（同刻事件在前，稳定）。key 在列表内唯一：从台账补过的任务里可能有 seq 相同的两条
 * 不同消息（重启收口补的那条与台账里的老消息撞号），不能只拿 seq 当 key。
 */
type ProcessEntry = { type: 'event'; key: string; ts: number; event: BrainTaskMessage } | { type: 'artifact'; key: string; ts: number; artifact: ReplayTaskArtifact };

export function processEntries(task: Pick<ReplayTask, 'events' | 'artifacts'>): ProcessEntry[] {
  const used = new Map<string, number>();
  const eventKey = (event: BrainTaskMessage): string => {
    const base = `e-${event.seq}-${event.ts}`;
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };
  const entries: ProcessEntry[] = [
    ...task.events.map((event): ProcessEntry => ({ type: 'event', key: eventKey(event), ts: event.ts, event })),
    ...task.artifacts.map((artifact): ProcessEntry => ({ type: 'artifact', key: artifact.key, ts: artifact.ts, artifact })),
  ];
  return entries.map((entry, order) => ({ entry, order })).sort((a, b) => (a.entry.ts !== b.entry.ts ? a.entry.ts - b.entry.ts : a.order - b.order)).map((wrapped) => wrapped.entry);
}

function ArtifactPill({ children }: { children: React.ReactNode }) {
  return <span style={{ fontSize: 10.5, lineHeight: '16px', padding: '1px 7px', borderRadius: 999, background: 'transparent', color: TEXT_SECONDARY, border: `1px solid ${BORDER_SUBTLE}`, whiteSpace: 'nowrap' }}>{children}</span>;
}

function OutcomePill({ tone, children }: { tone: 'ok' | 'critical' | 'neutral'; children: React.ReactNode }) {
  if (tone === 'neutral') {
    return <span style={{ fontSize: 11, lineHeight: '16px', padding: '1px 7px', borderRadius: 999, background: 'transparent', color: TEXT_SECONDARY, border: `1px solid ${BORDER_SUBTLE}` }}>{children}</span>;
  }
  return (
    <span style={{ fontSize: 11, lineHeight: '16px', padding: '1px 7px', borderRadius: 999, background: statusTint(tone, tone === 'ok' ? '#EAF6EE' : '#FCECEC'), color: tone === 'ok' ? STATUS_OK : STATUS_CRITICAL, border: '1px solid transparent' }}>{children}</span>
  );
}

/** 被停下的任务（打断线：cancelled / destroyed）——收尾说明是停止原因，不是失败。 */
function isStopped(task: Pick<ReplayTask, 'status'>): boolean {
  return task.status === 'cancelled' || task.status === 'destroyed';
}

/** 子任务组（折叠在父任务过程末尾）：「子任务 k/N」+ 每个子任务一行（状态点 · 目标 · 状态），点开看它自己的过程。 */
function SubtaskSection({ subtasks, fadeTo }: { subtasks: ReplayTask[]; fadeTo: string }) {
  const m = useMessages();
  const words = m.chat.subtasks;
  const statusWords = m.replay.tasks.status as Record<string, string>;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const settled = subtasks.filter((task) => !task.active).length;
  const toggle = (id: string): void =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <ProcessRow pill={<ArtifactPill>{words.count(settled, subtasks.length)}</ArtifactPill>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        {subtasks.map((task) => {
          const expanded = open.has(task.id);
          const status = statusWords[task.status] ?? task.status;
          return (
            <div key={task.id} style={{ borderLeft: `2px solid ${BORDER_SUBTLE}`, paddingLeft: 8 }}>
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={`${words.tag}：${task.title}`}
                onClick={() => toggle(task.id)}
                style={{ display: 'flex', alignItems: 'center', gap: 6, width: '100%', border: 0, background: 'transparent', padding: '2px 0', cursor: 'pointer', textAlign: 'left', fontSize: 12.5, color: 'inherit' }}
              >
                {expanded ? <UpOutlined style={{ fontSize: 9, color: TEXT_SECONDARY }} /> : <DownOutlined style={{ fontSize: 9, color: TEXT_SECONDARY }} />}
                <span title={status} style={{ width: 7, height: 7, borderRadius: '50%', flex: 'none', background: statusDot(task) }} />
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</span>
                <span style={{ flex: 'none', fontSize: 11, color: TEXT_SECONDARY }}>{status}</span>
              </button>
              {expanded && <TaskProcess task={task} maxHeight={240} fadeTo={fadeTo} />}
            </div>
          );
        })}
      </div>
    </ProcessRow>
  );
}

export function TaskProcess({ task, maxHeight = 360, fadeTo = BG_CONTAINER }: { task: ReplayTask; maxHeight?: number; fadeTo?: string }) {
  const m = useMessages();
  const words = m.replay.tasks;
  const [visible, setVisible] = useState(TASK_PROCESS_BATCH);
  const entries = processEntries(task);
  const shown = entries.slice(0, visible);
  const remaining = entries.length - shown.length;
  const subtasks = task.subtasks ?? [];
  const empty = entries.length === 0 && task.result === undefined && task.error === undefined && subtasks.length === 0;
  return (
    <div role="log" aria-label={task.title} style={{ maxHeight, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12.5, padding: '6px 0' }}>
      {empty && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {words.processEmpty}
        </Typography.Text>
      )}
      {shown.map((entry) =>
        entry.type === 'event' ? (
          <ProcessRow key={entry.key} ts={entry.ts} pill={<TaskEventKindPill kind={entry.event.kind} size={10.5} />}>
            <TaskEventBody event={entry.event} fontSize={12.5} lines={5} chars={260} fadeTo={fadeTo} />
          </ProcessRow>
        ) : (
          <ProcessRow key={entry.key} ts={entry.ts} pill={<ArtifactPill>{entry.artifact.kind === 'card' ? words.card : words.block}</ArtifactPill>}>
            {entry.artifact.kind === 'card' ? <CardRenderer card={entry.artifact.card} /> : <ContentBlockRenderer block={entry.artifact.block} />}
          </ProcessRow>
        ),
      )}
      {remaining > 0 && (
        <div style={{ display: 'flex', justifyContent: 'center' }}>
          <Button size="small" onClick={() => setVisible((count) => count + TASK_PROCESS_BATCH)}>
            {m.activity.showMore(Math.min(TASK_PROCESS_BATCH, remaining), remaining)}
          </Button>
        </div>
      )}
      {remaining <= 0 && subtasks.length > 0 && <SubtaskSection subtasks={subtasks} fadeTo={fadeTo} />}
      {remaining <= 0 && task.result !== undefined && (
        <ProcessRow ts={task.endedAt} pill={<OutcomePill tone="ok">{words.result}</OutcomePill>}>
          <CollapsibleText text={task.result} fontSize={12.5} lines={6} chars={360} fadeTo={fadeTo} />
        </ProcessRow>
      )}
      {remaining <= 0 && isStopped(task) && (
        <ProcessRow ts={task.endedAt} pill={<OutcomePill tone="neutral">{(words.status as Record<string, string>)[task.status] ?? task.status}</OutcomePill>}>
          <TaskStopNote cancelReason={task.cancelReason} frontDetached={task.frontDetached} style={{ fontSize: 12, display: 'block' }} />
          {task.error !== undefined && <CollapsibleText text={task.error} markdown={false} fontSize={12.5} lines={3} chars={200} fadeTo={fadeTo} />}
        </ProcessRow>
      )}
      {remaining <= 0 && !isStopped(task) && task.error !== undefined && (
        <ProcessRow ts={task.endedAt} pill={<OutcomePill tone="critical">{words.error}</OutcomePill>}>
          <TaskStopNote cancelReason={task.cancelReason} style={{ fontSize: 12, display: 'block' }} />
          <CollapsibleText text={task.error} markdown={false} fontSize={12.5} lines={5} chars={300} fadeTo={fadeTo} />
        </ProcessRow>
      )}
    </div>
  );
}

function statusDot(task: ReplayTask): string {
  if (task.status === 'failed') return STATUS_CRITICAL_FILL;
  if (task.active) return STATUS_WARNING_FILL;
  if (isStopped(task)) return '#8a8a8a'; // 已停止：中性灰（与对话页任务卡同口径），不是失败也不是完成
  return '#0072b2';
}

export function ReplayTaskList({ tasks }: { tasks: ReplayTask[] }) {
  const navigate = useNavigate();
  const m = useMessages();
  const words = m.replay.tasks;
  const subtaskWords = m.chat.subtasks;
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  if (tasks.length === 0) {
    return (
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {words.empty}
      </Typography.Text>
    );
  }
  const toggle = (id: string): void =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div>
      {tasks.map((task) => {
        const expanded = open.has(task.id);
        // 停止原因（用户停止 / 口头取消 / 超时 / 重启中断…）排在说明最前：被停下与失败一眼可分
        const stopNote = stopNoteParts(m.chat.taskStop, {
          ...(task.cancelReason !== undefined ? { cancelReason: task.cancelReason } : {}),
          ...(task.frontDetached === true ? { frontDetached: true } : {}),
        }).join(' · ');
        const detail = task.error ?? task.result ?? (task.rounds !== undefined ? words.steps(task.rounds) : words.events(task.events.length));
        // 派过子任务的标「子任务 k/N」；父任务不在本会话里、单独成行的子任务标「子任务」
        const children = task.subtasks ?? [];
        const subtaskNote =
          children.length > 0 ? subtaskWords.count(children.filter((child) => !child.active).length, children.length) : task.parentTaskId !== undefined ? subtaskWords.tag : '';
        const meta = [stopNote, subtaskNote, detail].filter((part) => part !== '').join(' · ');
        const status = (words.status as Record<string, string>)[task.status] ?? task.status;
        return (
          <div key={task.id} style={{ borderTop: `1px solid ${BORDER_SUBTLE}` }}>
            <div style={{ display: 'grid', gridTemplateColumns: '14px 8px 1fr auto auto', gap: 8, alignItems: 'center', padding: '7px 0', fontSize: 12.5 }}>
              <button
                type="button"
                aria-expanded={expanded}
                aria-label={expanded ? words.collapse : words.expand}
                onClick={() => toggle(task.id)}
                style={{ border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: TEXT_SECONDARY, lineHeight: 1 }}
              >
                {expanded ? <UpOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
              </button>
              <span title={status} style={{ width: 8, height: 8, borderRadius: '50%', background: statusDot(task) }} />
              <div role="button" tabIndex={0} onClick={() => toggle(task.id)} onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && toggle(task.id)} style={{ minWidth: 0, cursor: 'pointer' }}>
                <div style={{ fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</div>
                <div style={{ fontSize: 11, color: TEXT_SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {status} · {meta}
                </div>
              </div>
              <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY }}>{task.endedAt !== undefined ? formatDurationShort(Math.max(task.endedAt - task.createdAt, 0)) : ''}</span>
              <Tooltip title={words.open}>
                <Button type="text" size="small" aria-label={words.open} icon={<RightOutlined />} onClick={() => navigate(`/tasks/${encodeURIComponent(task.id)}`)} />
              </Tooltip>
            </div>
            {expanded && <TaskProcess task={task} />}
          </div>
        );
      })}
    </div>
  );
}
