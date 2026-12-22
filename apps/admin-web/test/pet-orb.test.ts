import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage, DelegationUpdateMessage } from '@cpmo/protocol';
import { activity } from '../src/i18n/messages/zh-CN/activity';
import { selectOrbActivity } from '../src/pet/orb/activity';
import { rebuildDelegationMessages } from '../src/store/hydrate';
import { emptyFrameView, initialFrameContext, reduceServerFrame } from '../src/store/serverFrame';

const task: DelegationUpdateMessage = {
  type: 'delegation.update', delegationId: 'd', status: 'running', summary: '用户原话', ts: 100,
};
const call = {
  type: 'delegation.message', delegationId: 'd', seq: 1, role: 'assistant', kind: 'tool_call',
  content: 'web_search 用户原话', tool: { name: 'web_search', callId: 'c1' }, iteration: 1, ts: 200,
} as const;

describe('圆球执行动态', () => {
  it('实时、跟随和回灌均保留工具名；工具返回只显示标识，任务结束后撤下', () => {
    const live = reduceServerFrame(emptyFrameView(), call, initialFrameContext(), { now: 200 }).view!.delegationMessages!;
    const replay = rebuildDelegationMessages([{
      sessionId: 's', generation: 1, ordinal: 1, direction: 'down', eventType: call.type,
      eventJson: JSON.stringify(call), sizeBytes: 100, createdAt: 200,
    }]);
    expect(live).toEqual(replay);
    expect(selectOrbActivity([task], live, undefined, 'listen', activity, 4000)?.label).toBe('调用工具 web_search');
    const result: BrainTaskMessage = {
      seq: 2, taskId: 'd', role: 'tool', kind: 'tool_result', content: '[web_search] 原始结果', iteration: 1, ts: 4100,
    };
    const events = { d: [...live.d!, result] };
    expect(selectOrbActivity([task], events, undefined, 'listen', activity, 4200)?.label).toBe('工具结果 web_search');
    expect(selectOrbActivity([task], events, undefined, 'listen', activity, 7000)?.label).toBe('后台处理中');
    const stopped = { ...task, status: 'cancelled', ts: 4400 } as const;
    expect(selectOrbActivity([stopped], events, undefined, 'listen', activity, 4400)?.label).toBe('已停止');
    expect(selectOrbActivity([stopped], events, undefined, 'listen', activity, 7000)).toBeUndefined();
  });

  it('短动作不引用任务内容，过期后恢复并行工具进度；等待回答时隐藏问题原文', () => {
    const msg: BrainTaskMessage = {
      taskId: 'd', role: 'assistant', kind: 'progress', content: '用户原话', ts: 200, seq: 1, iteration: 1,
      progress: { phase: 'tool', round: 1, maxRounds: 8, elapsedMs: 100, ts: 200, note: '用户原话',
        parallel: { done: 1, total: 2, tools: ['read_file'] } },
    };
    const action = { type: 'delegation.action', action: 'append', title: '原话', text: '原话', reply: '原话', ts: 300 } as const;
    const label = (now: number) => selectOrbActivity([task], { d: [msg] }, action, 'listen', activity, now)?.label;
    expect(label(310)).toBe('已补充到后台任务');
    expect(label(4000)).toBe('执行工具 并行 1/2（read_file）');
    msg.progress!.phase = 'awaiting_user';
    expect(label(4100)).toBe('等你回答');
  });

  it('前台无工具名时跟随 lane，退出工具阶段即清除', () => {
    expect(selectOrbActivity([], {}, undefined, 'tool_call', activity, 0)?.label).toBe('正在调用工具');
    expect(selectOrbActivity([], {}, undefined, 'listen', activity, 1)).toBeUndefined();
  });
});
