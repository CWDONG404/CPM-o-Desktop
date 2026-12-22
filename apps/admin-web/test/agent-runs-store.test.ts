/**
 * 子智能体运行台账（store/agentRuns 纯函数）与文案口径（components/agent-runs/agentRunText）：
 * upsert 按 createdAt 升序归组、已结束的不被迟到的「运行中」打回去、finished 后仍保留；帧解析残帧一律 undefined；
 * 一句详情按排队 / 等待 / 运行中 / 已结束取不同来源；按任务计数（subagent 步骤折叠见 task-events.test.tsx）。
 */
import { describe, expect, it } from 'vitest';
import type { AgentRunSummary } from '@cpmo/protocol';
import {
  EMPTY_AGENT_RUNS,
  agentRunsOfTask,
  mergeAgentRun,
  parseAgentRunEventFrame,
  upsertAgentRun,
  upsertAgentRuns,
  useAgentRunsStore,
} from '../src/store/agentRuns';
import {
  agentRunBadgeStatus,
  agentRunCounts,
  agentRunDelegationText,
  agentRunDetailText,
  agentRunDisplayName,
  agentRunDurationMs,
  agentRunToolsText,
  sortAgentRuns,
} from '../src/components/agent-runs/agentRunText';
import { getMessages } from '../src/i18n/messages';

const zh = getMessages('zh-CN').chat.agentRuns;

function run(id: string, overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return { runId: id, profile: 'claude', label: 'Claude Code', status: 'running', task: '整理 docs', taskId: 't-1', createdAt: 1_000, startedAt: 1_100, ...overrides };
}

describe('store/agentRuns 纯函数', () => {
  it('upsert：按 createdAt 升序归到所属任务；同一运行更新不重复；不同任务各归各的', () => {
    let index = upsertAgentRun(EMPTY_AGENT_RUNS, run('ar_b', { createdAt: 2_000 }));
    index = upsertAgentRun(index, run('ar_a', { createdAt: 1_000 }));
    index = upsertAgentRun(index, run('ar_c', { createdAt: 3_000, taskId: 't-2' }));
    expect(index.byTask['t-1']).toEqual(['ar_a', 'ar_b']);
    expect(index.byTask['t-2']).toEqual(['ar_c']);
    const updated = upsertAgentRun(index, run('ar_b', { createdAt: 2_000, currentTool: 'Edit docs/index.md' }));
    expect(updated.byTask['t-1']).toEqual(['ar_a', 'ar_b']);
    expect(agentRunsOfTask(updated, 't-1').map((item) => item.currentTool)).toEqual([undefined, 'Edit docs/index.md']);
    expect(agentRunsOfTask(updated, 't-none')).toEqual([]);
  });

  it('已结束的运行保留，且不被迟到的「运行中」帧 / 旧对账结果打回去', () => {
    const finished = run('ar_a', { status: 'succeeded', endedAt: 5_000, durationMs: 3_900 });
    let index = upsertAgentRun(EMPTY_AGENT_RUNS, finished);
    const stale = upsertAgentRun(index, run('ar_a', { status: 'running' }));
    expect(stale).toBe(index); // 内容没变：原索引
    expect(mergeAgentRun(finished, run('ar_a', { status: 'queued' }))).toBe(finished);
    expect(mergeAgentRun(run('ar_a', { status: 'running' }), finished)).toBe(finished);
    index = upsertAgentRuns(index, [run('ar_b', { createdAt: 900, status: 'failed' })]);
    expect(index.byTask['t-1']).toEqual(['ar_b', 'ar_a']);
    expect(index.byRun.ar_a?.status).toBe('succeeded');
  });

  it('zustand 容器：applyEvent / hydrateTask 写入同一张表', () => {
    useAgentRunsStore.getState().reset();
    useAgentRunsStore.getState().applyEvent({ type: 'queued', run: run('ar_q', { status: 'queued', createdAt: 10 }), ts: 10 });
    useAgentRunsStore.getState().hydrateTask('t-1', { active: [run('ar_r', { createdAt: 20 })], recent: [run('ar_d', { createdAt: 5, status: 'cancelled' })] });
    expect(useAgentRunsStore.getState().byTask['t-1']).toEqual(['ar_d', 'ar_q', 'ar_r']);
    useAgentRunsStore.getState().reset();
    expect(useAgentRunsStore.getState().byTask).toEqual({});
  });

  it('帧解析：合法帧还原事件；非 JSON / 别的帧型 / 缺 runId、taskId、status / 状态或事件类型不认识 → undefined', () => {
    const frame = JSON.stringify({ type: 'agent_run.event', data: { type: 'progress', run: run('ar_a'), ts: 42 } });
    expect(parseAgentRunEventFrame(frame)).toMatchObject({ type: 'progress', ts: 42, run: { runId: 'ar_a', taskId: 't-1' } });
    expect(parseAgentRunEventFrame({ type: 'agent_run.event', data: { type: 'finished', run: run('ar_a', { status: 'failed' }) } })?.ts).toBeTypeOf('number');
    expect(parseAgentRunEventFrame('not json')).toBeUndefined();
    expect(parseAgentRunEventFrame(JSON.stringify({ type: 'delegation.event', data: { delegationId: 'd', status: 'done' } }))).toBeUndefined();
    expect(parseAgentRunEventFrame({ type: 'agent_run.event', data: { type: 'progress' } })).toBeUndefined();
    expect(parseAgentRunEventFrame({ type: 'agent_run.event', data: { type: 'progress', run: { runId: 'ar_a', status: 'running' } } })).toBeUndefined();
    expect(parseAgentRunEventFrame({ type: 'agent_run.event', data: { type: 'progress', run: run('ar_a', { status: 'exploded' as never }) } })).toBeUndefined();
    expect(parseAgentRunEventFrame({ type: 'agent_run.event', data: { type: 'exploded', run: run('ar_a') } })).toBeUndefined();
    expect(parseAgentRunEventFrame(null)).toBeUndefined();
    expect(parseAgentRunEventFrame(7)).toBeUndefined();
  });
});

describe('agentRunText 口径', () => {
  it('显示名：label 优先；空 label 回落内置档位表，再回落档位名', () => {
    expect(agentRunDisplayName({ label: 'Claude Code', profile: 'claude' })).toBe('Claude Code');
    expect(agentRunDisplayName({ label: '', profile: 'codex' })).toBe('Codex');
    expect(agentRunDisplayName({ label: ' ', profile: 'my-cli' })).toBe('my-cli');
  });

  it('七态 → 徽章八态；用时：运行中按 now 现算、排队中缺省、已结束用摘要', () => {
    expect(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout', 'interrupted'].map((status) => agentRunBadgeStatus(status as AgentRunSummary['status']))).toEqual([
      'detected',
      'running',
      'success',
      'failed',
      'stopped',
      'failed',
      'aborted',
    ]);
    expect(agentRunDurationMs(run('a', { status: 'running', startedAt: 1_000, durationMs: 5 }), 4_000)).toBe(3_000);
    expect(agentRunDurationMs(run('a', { status: 'queued', startedAt: undefined }), 4_000)).toBeUndefined();
    expect(agentRunDurationMs(run('a', { status: 'succeeded', durationMs: 48_000 }), 999_999)).toBe(48_000);
  });

  it('一句详情：排队 → 前面几个；等待 → 等你回答 / 批准；运行中 → 正在工具，否则进度；已结束 → 结果 / 错误 / 进度', () => {
    expect(agentRunDetailText(run('a', { status: 'queued', queueAhead: 1 }), zh)).toBe('排队：前面 1 个');
    expect(agentRunDetailText(run('a', { status: 'queued' }), zh)).toBeUndefined();
    expect(agentRunDetailText(run('a', { waiting: { kind: 'approval', text: 'Bash npm test', since: 1 } }), zh)).toBe('等你批准：Bash npm test');
    expect(agentRunDetailText(run('a', { waiting: { kind: 'question', text: '用哪个库？', since: 1 } }), zh)).toBe('等你回答：用哪个库？');
    expect(agentRunDetailText(run('a', { currentTool: 'Edit docs/index.md', progressText: '目录里有 14 个文件' }), zh)).toBe('正在 Edit docs/index.md');
    expect(agentRunDetailText(run('a', { progressText: '目录里有 14 个文件' }), zh)).toBe('目录里有 14 个文件');
    expect(agentRunDetailText(run('a', { status: 'succeeded', resultSummary: '已生成 3 个文件', progressText: 'x' }), zh)).toBe('已生成 3 个文件');
    expect(agentRunDetailText(run('a', { status: 'timeout', error: '子智能体超时（7200 秒）' }), zh)).toBe('子智能体超时（7200 秒）');
    expect(agentRunDetailText(run('a', { status: 'interrupted', lastProgress: { at: 1, text: '调用 Bash：npm test' } }), zh)).toBe('调用 Bash：npm test');
  });

  it('工具调用 / 委派说明：0 次不说；有失败附上；没有 origin 不说', () => {
    expect(agentRunToolsText(run('a'), zh)).toBeUndefined();
    expect(agentRunToolsText(run('a', { stats: { toolCalls: 0, toolErrors: 0, notes: 2 } }), zh)).toBeUndefined();
    expect(agentRunToolsText(run('a', { stats: { toolCalls: 12, toolErrors: 0, notes: 2 } }), zh)).toBe('12 次工具调用');
    expect(agentRunToolsText(run('a', { stats: { toolCalls: 12, toolErrors: 2, notes: 2 } }), zh)).toBe('12 次工具调用（2 次失败）');
    expect(agentRunDelegationText(run('a'), zh)).toBeUndefined();
    expect(agentRunDelegationText(run('a', { origin: { toolCallId: 'c' } }), zh)).toBeUndefined();
    expect(agentRunDelegationText(run('a', { origin: { iteration: 3, toolCallId: 'c' } }), zh)).toBe('第 3 轮委派');
  });

  it('计数与排序：active / done / failed；active + recent 合并去重按 createdAt 升序', () => {
    const runs = [run('a', { createdAt: 3, status: 'succeeded' }), run('b', { createdAt: 1 }), run('c', { createdAt: 2, status: 'timeout' }), run('a', { createdAt: 3, status: 'succeeded' })];
    expect(sortAgentRuns(runs).map((item) => item.runId)).toEqual(['b', 'c', 'a']);
    expect(agentRunCounts(sortAgentRuns(runs))).toEqual({ total: 3, active: 1, done: 2, failed: 1 });
  });
});
