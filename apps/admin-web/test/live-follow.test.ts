/**
 * 非持有窗口跟随（桌宠 / 对话页同步的设计说明 §5）：
 * - 两份 reducer 状态模拟两个窗口：持有者按原序吃 N 帧；旁观者先用前 k 帧重放成快照（seq=k），再喂 k+1..N，
 *   并掺入重复帧与乱序旧帧（seq ≤ 本地）→ 丢弃；两边 transcript / units / delegations / session 等深度相等；
 * - 旁路效果只以 FrameEffects 描述（思考流 / 查询失效），不碰 store；
 * - resyncPlan 三种结果、shouldApply、interaction.frame / 台账行解析、重放窗口起点、「自己刚结束的会话」判定。
 * 纯 Node（reducer 与判定层不碰 window）。
 */
import { describe, expect, it } from 'vitest';
import type { InteractionObserverFrame } from '@cpmo/protocol';
import {
  emptyFrameView,
  initialFrameContext,
  isObserverFrame,
  reduceServerFrame,
  type FrameEffects,
  type FrameReduceContext,
  type SessionFrameView,
} from '../src/store/serverFrame';
import {
  FOLLOW_REPLAY_ORDINALS,
  classifyLiveFrame,
  frameFromWireRecord,
  isOwnSession,
  maxOrdinal,
  parseInteractionFrame,
  parseLiveState,
  replayWindowStart,
  resyncPlan,
  shouldApply,
  type FollowedLive,
} from '../src/store/liveFollow';

const T0 = 1_700_000_000_000;
type Lane = Extract<InteractionObserverFrame, { type: 'unit.tick' }>['lane'];
const tick = (unitIndex: number, lane: Lane, interrupted = false): InteractionObserverFrame => ({
  type: 'unit.tick',
  unitIndex,
  lane,
  ts: T0 + unitIndex * 1_000,
  ...(interrupted ? { interrupted: true } : {}),
});
const said = (text: string, turn: number): InteractionObserverFrame => ({ type: 'transcript.delta', role: 'assistant', text, turn });
const heard = (text: string, utteranceId: string): InteractionObserverFrame => ({ type: 'transcript.delta', role: 'user', text, source: 'asr', utteranceId });
const partial = (utteranceId: string, text: string): InteractionObserverFrame => ({ type: 'transcript.partial', role: 'user', utteranceId, text });
const delegation = (status: 'queued' | 'running' | 'done', ts: number): InteractionObserverFrame => ({ type: 'delegation.update', delegationId: 'd1', status, summary: '查天气', ts });

/** 持有者看到的下行帧（服务端原序；seq = 下标 + 1，与台账 ordinal 同义）。 */
const FRAMES: InteractionObserverFrame[] = [
  { type: 'session.state', active: true, muted: false, sessionId: 'core-1', startedAt: T0, backendPhase: 'ready' },
  tick(1, 'listen'),
  partial('utt-1', '今天天'),
  partial('utt-1', '今天天气怎么样'),
  heard('今天天气怎么样？', 'utt-1'),
  tick(2, 'think'),
  { type: 'transcript.think', phase: 'begin', text: '' },
  { type: 'transcript.think', phase: 'delta', text: '先查天气' },
  { type: 'transcript.think', phase: 'end', text: '' },
  delegation('queued', T0 + 2_500),
  tick(3, 'tool_call'),
  { type: 'delegation.message', delegationId: 'd1', seq: 1, role: 'assistant', kind: 'progress', content: '正在查询', iteration: 1, ts: T0 + 3_200 },
  delegation('running', T0 + 3_300),
  tick(4, 'speak'),
  said('今天', 1),
  said('晴，', 1),
  tick(5, 'speak'),
  said('25 度。', 1),
  tick(6, 'listen'),
  delegation('done', T0 + 6_500),
  tick(7, 'listen'),
  said('还有什么要问的？', 2),
  tick(8, 'speak'),
  { type: 'session.state', active: true, muted: false, sessionId: 'core-1', startedAt: T0, interrupted: true, interruptedTurn: 2 },
  tick(9, 'listen', true),
  { type: 'session.state', active: true, muted: false, sessionId: 'core-1', startedAt: T0, title: '天气' },
];
/** 第 i 帧（从 0 数）的「时刻」：两边同一口径（实时 = 到达时刻；重放 = 落账时刻；测试里都取确定值）。 */
const at = (index: number): number => T0 + index * 100;

interface Window {
  view: SessionFrameView;
  ctx: FrameReduceContext;
  effects: FrameEffects[];
}

function freshWindow(): Window {
  return { view: emptyFrameView(), ctx: initialFrameContext(), effects: [] };
}

function feed(window: Window, frame: InteractionObserverFrame, now: number): void {
  const result = reduceServerFrame(window.view, frame, window.ctx, { now });
  window.ctx = result.ctx;
  if (result.view !== null) window.view = { ...window.view, ...result.view };
  window.effects.push(result.effects);
}

/** 旁观者的 store 守卫：跟随中、seq 比本地新才吃（store.applyObservedFrame 的纯逻辑）。 */
function observe(window: Window, local: FollowedLive, seq: number, frame: InteractionObserverFrame, now: number): FollowedLive {
  if (!shouldApply(seq, local.seq)) return local;
  feed(window, frame, now);
  return { ...local, seq };
}

describe('持有者与旁观者走同一个 reducer', () => {
  it('旁观者先重放前 k 帧成快照，再吃 k+1..N（掺重复帧与乱序旧帧→丢弃）：两边视图深度相等', () => {
    const holder = freshWindow();
    FRAMES.forEach((frame, index) => feed(holder, frame, at(index)));

    const k = 12;
    const observer = freshWindow();
    FRAMES.slice(0, k).forEach((frame, index) => feed(observer, frame, at(index)));
    let local: FollowedLive = { wireSessionId: 'interaction-1-1', sessionId: 'core-1', seq: k, synced: true };
    for (let index = k; index < FRAMES.length; index += 1) {
      const seq = index + 1;
      const frame = FRAMES[index]!;
      local = observe(observer, local, seq, frame, at(index));
      // 重复帧（刚吃过的）与乱序旧帧（快照里已有的）一律丢弃
      local = observe(observer, local, seq, frame, at(index) + 1);
      local = observe(observer, local, 3, FRAMES[2]!, at(index) + 2);
      local = observe(observer, local, k, FRAMES[k - 1]!, at(index) + 3);
    }
    expect(local.seq).toBe(FRAMES.length);
    expect(observer.view).toEqual(holder.view);
    // 跨帧上下文也一致（打断闸门 / 转写 id 计数 / 委派迁移表）
    expect(observer.ctx.gate).toEqual(holder.ctx.gate);
    expect(observer.ctx.transcriptId).toBe(holder.ctx.transcriptId);
    expect([...observer.ctx.delegationStatus]).toEqual([...holder.ctx.delegationStatus]);
  });

  it('持有者视图的形状符合预期：临时字被定稿原位替换、助手按回合切气泡、打断标记、委派合并与全历史', () => {
    const holder = freshWindow();
    FRAMES.forEach((frame, index) => feed(holder, frame, at(index)));
    const { view } = holder;
    expect(view.session).toMatchObject({ sessionId: 'core-1', title: '天气' });
    expect(view.transcript.map((entry) => [entry.role, entry.text, entry.closed === true, entry.interrupted === true])).toEqual([
      ['user', '今天天气怎么样？', true, false],
      ['assistant', '今天晴，25 度。', true, false],
      ['assistant', '还有什么要问的？', true, true],
    ]);
    expect(view.transcript[0]?.utteranceIds).toEqual(['utt-1']);
    expect(view.transcript[0]?.partial).toBeUndefined();
    expect(view.transcript.map((entry) => entry.id)).toEqual([1, 2, 3]);
    expect(view.units.map((unit) => unit.lane)).toEqual(['listen', 'think', 'tool_call', 'speak', 'speak', 'listen', 'listen', 'speak', 'listen']);
    // 五轨工具事件：委派状态迁移在下一拍落格（queued 首见 → 第 3 拍；done → 第 7 拍）
    expect(view.units[2]?.toolEvents?.length).toBeGreaterThan(0);
    expect(view.units[6]?.toolEvents?.length).toBeGreaterThan(0);
    expect(view.interrupts).toEqual([{ unitIndex: 9, ts: T0 + 9_000 }]);
    expect(view.delegations).toEqual([{ type: 'delegation.update', delegationId: 'd1', status: 'done', summary: '查天气', ts: T0 + 6_500 }]);
    expect(view.delegationEvents.map((event) => event.status)).toEqual(['queued', 'running', 'done']);
    expect(view.delegationMessages.d1?.map((item) => item.content)).toEqual(['正在查询']);
  });

  it('旁路效果只描述不执行：思考帧 / 打断 / 委派与会话身份变化各自落在 FrameEffects', () => {
    const holder = freshWindow();
    FRAMES.forEach((frame, index) => feed(holder, frame, at(index)));
    const thinks = holder.effects.filter((effects) => effects.think !== undefined);
    expect(thinks.map((effects) => effects.think?.phase)).toEqual(['begin', 'delta', 'end']);
    expect(holder.effects.filter((effects) => effects.thinkInterrupt === true)).toHaveLength(1);
    expect(holder.effects.filter((effects) => effects.invalidateTasks === true)).toHaveLength(3);
    // 首帧建立身份、末帧改标题 → 两次；中间的打断帧身份没变不失效
    expect(holder.effects.filter((effects) => effects.invalidateSessions === true)).toHaveLength(2);
  });

  it('持有者独有的附加轨（视频源 / rmsDb）与播放态只由调用方注入；旁观者不带', () => {
    const holder = freshWindow();
    const result = reduceServerFrame(holder.view, tick(1, 'listen'), holder.ctx, { now: T0, unitExtras: { videoSource: 'camera', rmsDb: -32.5 } });
    expect(result.view?.units?.[0]).toMatchObject({ unitIndex: 1, videoSource: 'camera', rmsDb: -32.5 });
    const observer = freshWindow();
    const plain = reduceServerFrame(observer.view, tick(1, 'listen'), observer.ctx, { now: T0 });
    expect(plain.view?.units?.[0]).not.toHaveProperty('rmsDb');
    // 说完的回合：本地没在出声就不误标「已打断」；还在出声（wasPlaying）才标
    const spoken = freshWindow();
    [said('好的', 1), tick(1, 'speak'), tick(2, 'listen')].forEach((frame, index) => feed(spoken, frame, at(index)));
    const interrupt: InteractionObserverFrame = { type: 'session.state', active: true, muted: false, interrupted: true, interruptedTurn: 1 };
    expect(reduceServerFrame(spoken.view, interrupt, spoken.ctx, { now: T0 }).view?.transcript).toBeUndefined();
    expect(reduceServerFrame(spoken.view, interrupt, spoken.ctx, { now: T0, wasPlaying: true }).view?.transcript?.[0]?.interrupted).toBe(true);
  });

  it('白名单判定：音频 / 授权 / 定位请求不是旁观帧', () => {
    expect(isObserverFrame({ type: 'audio.out', pcm: '' })).toBe(false);
    expect(isObserverFrame({ type: 'prompt.closed', promptId: 'p', reason: 'answered' })).toBe(false);
    expect(isObserverFrame({ type: 'client.location.request', requestId: 'r', timeoutMs: 1 })).toBe(false);
    expect(isObserverFrame(tick(1, 'listen'))).toBe(true);
  });
});

describe('resyncPlan / shouldApply', () => {
  const live = { active: true, wireSessionId: 'w1', sessionId: 'core-1', seq: 120 };
  const synced: FollowedLive = { wireSessionId: 'w1', seq: 100, synced: true };

  it('本窗口持有 / 没有会话 / 老服务端不带台账会话号 → none', () => {
    expect(resyncPlan({ live, local: synced, holding: true })).toBe('none');
    expect(resyncPlan({ live: { active: false }, local: synced, holding: false })).toBe('none');
    expect(resyncPlan({ live: { active: true, sessionId: 'core-1' }, local: null, holding: false })).toBe('none');
  });

  it('没在跟 / 换了会话 / 上次快照没落地 → snapshot', () => {
    expect(resyncPlan({ live, local: null, holding: false })).toBe('snapshot');
    expect(resyncPlan({ live, local: { ...synced, wireSessionId: 'w0' }, holding: false })).toBe('snapshot');
    expect(resyncPlan({ live, local: { ...synced, synced: false }, holding: false })).toBe('snapshot');
  });

  it('同一会话：没给 seq / 没落后 → none；落后一页内 → incremental；落后更多 → snapshot', () => {
    expect(resyncPlan({ live: { ...live, seq: undefined }, local: synced, holding: false })).toBe('none');
    expect(resyncPlan({ live: { ...live, seq: 100 }, local: synced, holding: false })).toBe('none');
    expect(resyncPlan({ live: { ...live, seq: 99 }, local: synced, holding: false })).toBe('none');
    expect(resyncPlan({ live, local: synced, holding: false })).toBe('incremental');
    expect(resyncPlan({ live: { ...live, seq: 100 + 2_000 }, local: synced, holding: false })).toBe('incremental');
    expect(resyncPlan({ live: { ...live, seq: 100 + 2_001 }, local: synced, holding: false })).toBe('snapshot');
    expect(resyncPlan({ live: { ...live, seq: 150 }, local: synced, holding: false, maxGap: 10 })).toBe('snapshot');
  });

  it('shouldApply：只吃比本地新的', () => {
    expect(shouldApply(5, 4)).toBe(true);
    expect(shouldApply(4, 4)).toBe(false);
    expect(shouldApply(3, 4)).toBe(false);
  });
});

describe('解析：interaction.state / interaction.frame / 台账行', () => {
  it('parseLiveState 带 wireSessionId / seq（缺省或形状不对就不带）', () => {
    expect(parseLiveState({ active: true, sessionId: 's', wireSessionId: 'interaction-1-1', seq: 42 })).toEqual({ active: true, sessionId: 's', wireSessionId: 'interaction-1-1', seq: 42 });
    expect(parseLiveState({ active: true, wireSessionId: '', seq: -1 })).toEqual({ active: true });
    expect(parseLiveState({ active: false, wireSessionId: 'x', seq: 1 })).toEqual({ active: false });
  });

  it('parseInteractionFrame：白名单帧才认；classifyLiveFrame 分出归属 / 旁观帧 / 其它', () => {
    const data = { wireSessionId: 'interaction-1-1', sessionId: 'core-1', seq: 7, frame: tick(1, 'listen') };
    expect(parseInteractionFrame(data)).toEqual(data);
    expect(parseInteractionFrame({ ...data, sessionId: undefined })).toEqual({ wireSessionId: 'interaction-1-1', seq: 7, frame: tick(1, 'listen') });
    expect(parseInteractionFrame({ ...data, frame: { type: 'audio.out', pcm: '' } })).toBeUndefined();
    expect(parseInteractionFrame({ ...data, seq: 'x' })).toBeUndefined();
    expect(parseInteractionFrame({ ...data, wireSessionId: '' })).toBeUndefined();
    expect(classifyLiveFrame(JSON.stringify({ type: 'interaction.frame', data }))).toEqual({ kind: 'frame', data });
    expect(classifyLiveFrame({ type: 'interaction.state', data: { active: true, wireSessionId: 'w', seq: 1 } })).toEqual({ kind: 'live', state: { active: true, wireSessionId: 'w', seq: 1 } });
    expect(classifyLiveFrame({ type: 'interaction.frame', data: { ...data, frame: { type: 'prompt.request' } } })).toEqual({ kind: 'other' });
    expect(classifyLiveFrame({ type: 'delegation.event', data: {} })).toEqual({ kind: 'other' });
    expect(classifyLiveFrame('not json')).toEqual({ kind: 'other' });
  });

  it('frameFromWireRecord：只认 down 方向、白名单型、JSON 正常且 type 与行一致的台账行', () => {
    const row = { direction: 'down' as const, eventType: 'transcript.delta', eventJson: JSON.stringify(said('你好', 1)) };
    expect(frameFromWireRecord(row)).toEqual(said('你好', 1));
    expect(frameFromWireRecord({ ...row, direction: 'up' })).toBeUndefined();
    expect(frameFromWireRecord({ ...row, eventType: 'media.summary', eventJson: '{"type":"media.summary"}' })).toBeUndefined();
    expect(frameFromWireRecord({ ...row, eventJson: '{bad json' })).toBeUndefined();
    expect(frameFromWireRecord({ ...row, eventType: 'unit.tick' })).toBeUndefined();
  });

  it('maxOrdinal / replayWindowStart / isOwnSession', () => {
    expect(maxOrdinal([{ ordinal: 3 }, { ordinal: 9 }, { ordinal: 5 }], 0)).toBe(9);
    expect(maxOrdinal([], 7)).toBe(7);
    expect(replayWindowStart(undefined)).toBe(0);
    expect(replayWindowStart(100)).toBe(0);
    expect(replayWindowStart(FOLLOW_REPLAY_ORDINALS + 50)).toBe(50);
    expect(replayWindowStart(1_000, 400)).toBe(600);
    const live = { active: true, sessionId: 'core-1', wireSessionId: 'w1' };
    expect(isOwnSession(live, 'core-1', null)).toBe(true);
    expect(isOwnSession(live, 'core-2', null)).toBe(false);
    expect(isOwnSession(live, undefined, null)).toBe(false);
    expect(isOwnSession({ ...live, sessionId: undefined }, 'core-1', null)).toBe(false);
    // 已在跟随：store 里的 session 就是别人的那条，不算自己的
    expect(isOwnSession(live, 'core-1', { wireSessionId: 'w1', seq: 1, synced: true })).toBe(false);
  });
});
