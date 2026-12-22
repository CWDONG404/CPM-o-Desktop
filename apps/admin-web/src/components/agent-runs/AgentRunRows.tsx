/**
 * 对话页任务卡展开态里的子智能体子行（一行一个运行，createdAt 升序；步骤时间线之后、停止原因之前）：
 * 数据来自 store/agentRuns（管理 WS agent_run.event 实时回写，App 级 useAgentRunSync），挂载时按任务拉一次
 * GET /agent-runner/runs?taskId= 回灌（刷新 / 晚打开的卡也能看到早已派出的运行）；运行中的每秒重算用时。
 * 任务里没有子智能体时什么都不渲染（不占位）。「›」跳任务详情页 #agent-runs。
 */
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { fetchAgentRuns } from '../../api/admin';
import { useAgentRunsOfTask, useAgentRunsStore } from '../../store/agentRuns';
import { AgentRunRow } from './AgentRunRow';
import { isAgentRunLive } from './agentRunText';

/** 列表接口「最近结束」条数上限（服务端上限 50）。 */
export const AGENT_RUNS_HYDRATE_LIMIT = 50;

export function AgentRunRows({ taskId }: { taskId: string }) {
  const navigate = useNavigate();
  const runs = useAgentRunsOfTask(taskId);
  const hydrateTask = useAgentRunsStore((state) => state.hydrateTask);
  const anyLive = runs.some((run) => isAgentRunLive(run.status));
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let stopped = false;
    fetchAgentRuns({ taskId, limit: AGENT_RUNS_HYDRATE_LIMIT })
      .then((list) => {
        if (!stopped) hydrateTask(taskId, list);
      })
      .catch(() => undefined); // 网关缺席 / 旧任务：静默，子行不出现
    return () => {
      stopped = true;
    };
  }, [taskId, hydrateTask]);

  useEffect(() => {
    if (!anyLive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [anyLive]);

  if (runs.length === 0) return null;
  return (
    <ul className="cpm-agent-run-rows" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
      {runs.map((run) => (
        <AgentRunRow key={run.runId} run={run} variant="card" now={now} onOpen={() => navigate(`/tasks/${encodeURIComponent(taskId)}?from=chat#agent-runs`)} />
      ))}
    </ul>
  );
}
