/**
 * sub-agent 插件 —— 子 Agent 派发（挂在 AgentBus 上，对小脑表现为"会发消息的邻居"）。
 *
 * 真实实现：经 agent-runner 把三方 CLI agent（Claude Code / Codex / Grok / OpenCode / OpenHands / dsh）跑在
 * 该子 Agent 专属工作区里（architecture.md §9.5："同时是 sub-agent 插件的真实实现"）。
 * 完成/失败经总线通知；stop 取消底层执行。
 */
import { randomUUID } from 'node:crypto';
import { Context } from 'cordis';
import { BUS_PRIORITY } from '@cpmo/protocol';

declare module 'cordis' {
  interface Context {
    subAgent: SubAgentCenter;
  }
}

export type SubAgentStatus = 'running' | 'done' | 'failed' | 'stopped';

export interface SubAgentRecord {
  id: string;
  goal: string;
  sessionId?: string;
  /** 使用的 agent 档位（缺省用 agent-runner 配置的默认档）。 */
  profile?: string;
  status: SubAgentStatus;
  /** 完成后的产出摘要 / 失败原因。 */
  result?: string;
  createdAt: number;
  updatedAt: number;
}

const BUS_TOPIC_SUB_AGENT_DONE = 'sub-agent.done';
const BUS_TOPIC_SUB_AGENT_FAILED = 'sub-agent.failed';

export class SubAgentCenter {
  private readonly agents = new Map<string, SubAgentRecord>();

  constructor(private readonly ctx: Context) {}

  /** 派发子 Agent：立即返回 record，后台经 agent-runner 异步执行。 */
  spawn(goal: string, sessionId?: string, profile?: string): SubAgentRecord {
    const now = Date.now();
    const record: SubAgentRecord = {
      id: `agent_${randomUUID().slice(0, 8)}`,
      goal,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(profile !== undefined ? { profile } : {}),
    };
    this.agents.set(record.id, record);
    void this.execute(record);
    return record;
  }

  private async execute(record: SubAgentRecord): Promise<void> {
    const result = await this.ctx.agentRunner.run(record.goal, record.profile, {
      taskId: record.id,
      ...(record.sessionId !== undefined ? { sessionId: record.sessionId } : {}),
    });
    if (record.status !== 'running') return; // 已被 stop
    record.status = result.ok ? 'done' : 'failed';
    record.result = result.ok ? (result.resultText ?? '') : (result.error ?? '未知错误');
    record.updatedAt = Date.now();
    this.ctx.bus.publish({
      topic: result.ok ? BUS_TOPIC_SUB_AGENT_DONE : BUS_TOPIC_SUB_AGENT_FAILED,
      priority: result.ok ? BUS_PRIORITY.NORMAL : BUS_PRIORITY.HIGH,
      summary: result.ok
        ? `子Agent 完成：${record.goal.slice(0, 40)}`
        : `子Agent 失败：${(result.error ?? '').slice(0, 40)}`,
      source: 'sub-agent',
      body_ref: record.id,
      ...(record.sessionId !== undefined ? { session_id: record.sessionId } : {}),
    });
  }

  /** 停止：标记状态并取消底层执行（executor 缺席时仅标记）。 */
  stop(id: string): boolean {
    const record = this.agents.get(id);
    if (!record || record.status !== 'running') return false;
    record.status = 'stopped';
    record.updatedAt = Date.now();
    this.ctx.executor?.cancelTask(record.id);
    return true;
  }

  list(): SubAgentRecord[] {
    return [...this.agents.values()];
  }
}

export const name = 'sub-agent';
export const inject = {
  bus: { required: true },
  agentRunner: { required: true },
  executor: { required: false },
};

export function apply(ctx: Context): void {
  ctx.provide('subAgent', new SubAgentCenter(ctx));
}
