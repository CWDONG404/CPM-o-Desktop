/**
 * 桌宠 ⇄ 交互会话粘合（src/pet/session.ts；契约 docs/desktop-pet.md §7 / §8）：
 * - selectBubbles：用户气泡 = 最后一条 user、助手气泡 = 最后一条 assistant 所在回合（同 turn）的全部助手条目拼接
 *   （旧服务端不带 turn 只取最后一条）；partial → 弱化，closed=false → 打字光标；各自最后一条是空文本 → 不出气泡（不回退到更早的旧话）；
 * - endSession 分派：缺省 → disconnect()；keepBackground → disconnect({ keepBackground: true })；
 *   stopTasks → 逐个 stopDelegation（200 的乐观置「正在停止…」，失败不挡结束）后 disconnect({ keepBackground: false })；没有会话什么都不做；
 * - 开始：开始页偏好 → connect 选项（video 恒 false；记忆空间只在不是共同记忆时带）；已有会话不重复连；
 * - 会话归属：GET /interaction/live 宽松解析（含跟随用的 wireSessionId / seq）、失败按 inactive；
 *   管理 WS 帧分类（interaction.state / interaction.frame / prompt.event / delegation.event）。
 * 本仓前端测试没有 DOM：store 依赖载入时碰 window / localStorage，载入前摆最小桩；store 的动作用 setState 换成桩函数。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationUpdateMessage } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  // Node 22+ 自带一个读了就告警的 localStorage 访问器：直接覆盖（不读它），zustand persist 用这份内存实现
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
    localStorage,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

const api = vi.hoisted(() => ({
  stopped: [] as string[],
  failStop: new Set<string>(),
  live: undefined as unknown,
  liveFails: false,
}));

vi.mock('../src/api/admin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/admin')>()),
  stopDelegation: vi.fn(async (id: string) => {
    api.stopped.push(id);
    if (api.failStop.has(id)) throw new Error('delegation not running');
    return { delegationId: id, stopped: true };
  }),
}));
vi.mock('../src/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/http')>()),
  apiGet: vi.fn(async (path: string) => {
    if (path === '/interaction/live') {
      if (api.liveFails) throw new Error('HTTP 404: /interaction/live');
      return api.live;
    }
    return [];
  }),
}));

import {
  INACTIVE_LIVE,
  classifyAdminFrame,
  connectOptionsFromPrefs,
  endSession,
  fetchLiveState,
  parseLiveState,
  requiresEndChoice,
  selectBubbles,
  selectOrbBubbles,
  selectLiveDelegations,
  startSession,
} from '../src/pet/session';
import { useInteractionSessionStore, type TranscriptEntry } from '../src/store/interactionSession';
import { SHARED_MEMORY_NAMESPACE, useSessionPrefs } from '../src/store/sessionPrefs';

const entry = (id: number, role: 'user' | 'assistant', text: string, extra: Partial<TranscriptEntry> = {}): TranscriptEntry => ({ id, role, text, ts: id, ...extra });

const delegation = (delegationId: string, status: DelegationUpdateMessage['status']): DelegationUpdateMessage => ({
  type: 'delegation.update',
  delegationId,
  status,
  summary: `任务 ${delegationId}`,
  ts: 1_700_000_000_000,
});

describe('selectBubbles：最后一条 user / 最后一条 assistant', () => {
  it('空转写 → 两个都没有', () => {
    expect(selectBubbles([])).toEqual({ user: null, assistant: null });
  });

  it('各取各自的最后一条（不要求相邻）', () => {
    const bubbles = selectBubbles([
      entry(1, 'user', '早上好', { closed: true }),
      entry(2, 'assistant', '早！', { closed: true }),
      entry(3, 'user', '今天天气怎么样', { closed: true }),
      entry(4, 'assistant', '晴，', { closed: false }),
      entry(5, 'user', '要带伞吗', { partial: true }),
    ]);
    expect(bubbles.user).toEqual({ id: 5, role: 'user', text: '要带伞吗', partial: true, streaming: true, interrupted: false });
    expect(bubbles.assistant).toEqual({ id: 4, role: 'assistant', text: '晴，', partial: false, streaming: true, interrupted: false });
  });

  it('closed=true → 不显示打字光标；interrupted 透传', () => {
    const bubbles = selectBubbles([entry(7, 'assistant', '好的，马上', { closed: true, interrupted: true })]);
    expect(bubbles.assistant).toMatchObject({ streaming: false, interrupted: true });
    expect(bubbles.user).toBeNull();
  });

  it('最后一条是空文本 → 不出气泡（不回退到更早的旧话）', () => {
    const bubbles = selectBubbles([entry(1, 'assistant', '上一句', { closed: true }), entry(2, 'assistant', '   ')]);
    expect(bubbles.assistant).toBeNull();
  });

  it('同一回合被切成几条（说一半去调工具再接着说）：助手气泡拼接整个回合，id / 光标 / 临时字跟最后一条，打断取并集', () => {
    const bubbles = selectBubbles([
      entry(1, 'assistant', '我查一下，', { closed: true, turn: 3 }),
      entry(2, 'user', '好', { closed: true }),
      entry(3, 'assistant', '  ', { closed: true, turn: 3 }),
      entry(4, 'assistant', '今天晴 25 度。', { closed: false, turn: 3, interrupted: true }),
    ]);
    expect(bubbles.assistant).toEqual({ id: 4, role: 'assistant', text: '我查一下，\n今天晴 25 度。', partial: false, streaming: true, interrupted: true });
    expect(bubbles.user).toMatchObject({ id: 2, text: '好' });
  });

  it('回合号变了只显示最新回合；不带回合号（旧服务端）只取最后一条', () => {
    expect(selectBubbles([entry(1, 'assistant', '上一回合', { closed: true, turn: 1 }), entry(2, 'assistant', '这一回合', { turn: 2 })]).assistant?.text).toBe('这一回合');
    expect(selectBubbles([entry(1, 'assistant', '前半', { closed: true }), entry(2, 'assistant', '后半')]).assistant?.text).toBe('后半');
    // 最后一条是空文本：整回合都不出（不回退）
    expect(selectBubbles([entry(1, 'assistant', '前半', { closed: true, turn: 5 }), entry(2, 'assistant', '  ', { turn: 5 })]).assistant).toBeNull();
  });
});

describe('圆球字幕', () => {
  it.each([true, false])('用户转写不进入字幕，也不保留上一轮回复（partial=%s）', (partial) => {
    const transcript = [entry(1, 'assistant', '上一轮'), entry(2, 'user', '用户原话', { partial })];
    expect(selectOrbBubbles(transcript)).toEqual({ user: null, assistant: null });
    expect(selectOrbBubbles([...transcript, entry(3, 'assistant', '新回复')])).toMatchObject({
      user: null, assistant: { text: '新回复' },
    });
  });
});

describe('进行中委派（结束二选一 / 后台任务 N）', () => {
  const list = [delegation('a', 'running'), delegation('b', 'queued'), delegation('c', 'cancelling'), delegation('d', 'done'), delegation('e', 'failed')];

  it('只算 queued / running（与对话页右栏计数同口径）', () => {
    expect(selectLiveDelegations(list).map((item) => item.delegationId)).toEqual(['a', 'b']);
    expect(requiresEndChoice(list)).toBe(true);
    expect(requiresEndChoice([delegation('c', 'cancelling'), delegation('d', 'done')])).toBe(false);
  });
});

describe('endSession：按选择分派', () => {
  const disconnect = vi.fn();
  const markDelegationCancelling = vi.fn();

  beforeEach(() => {
    disconnect.mockReset();
    markDelegationCancelling.mockReset();
    api.stopped = [];
    api.failStop = new Set();
    useInteractionSessionStore.setState({
      status: 'connected',
      delegations: [delegation('a', 'running'), delegation('b', 'queued'), delegation('c', 'done')],
      disconnect,
      markDelegationCancelling,
    });
  });

  it('缺省 → disconnect()（不带参数，随会话取消）', async () => {
    await endSession();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(disconnect.mock.calls[0]).toEqual([]);
    expect(api.stopped).toEqual([]);
  });

  it('让后台做完 → disconnect({ keepBackground: true })，一个都不停', async () => {
    await endSession({ keepBackground: true });
    expect(disconnect.mock.calls).toEqual([[{ keepBackground: true }]]);
    expect(api.stopped).toEqual([]);
  });

  it('让后台做完但其实已没有进行中的任务 → 普通结束', async () => {
    useInteractionSessionStore.setState({ delegations: [delegation('c', 'done')] });
    await endSession({ keepBackground: true });
    expect(disconnect.mock.calls).toEqual([[{ keepBackground: false }]]);
  });

  it('停止任务 → 逐个停进行中的（queued / running），200 的乐观置「正在停止…」，失败不挡结束，再普通结束', async () => {
    api.failStop.add('b');
    await endSession({ stopTasks: true });
    expect(api.stopped).toEqual(['a', 'b']);
    expect(markDelegationCancelling.mock.calls).toEqual([['a']]);
    expect(disconnect.mock.calls).toEqual([[{ keepBackground: false }]]);
  });

  it('没有会话 → 什么都不做', async () => {
    useInteractionSessionStore.setState({ status: 'idle' });
    await endSession({ stopTasks: true });
    await endSession();
    expect(disconnect).not.toHaveBeenCalled();
    expect(api.stopped).toEqual([]);
  });
});

describe('开始会话：开始页同一份偏好', () => {
  it('connectOptionsFromPrefs：video 恒 false；共同记忆不带 memoryNamespace', () => {
    expect(connectOptionsFromPrefs({ muteOnConnect: true, fc: false, memoryNamespace: SHARED_MEMORY_NAMESPACE, shareFullTextWithBackground: false })).toEqual({
      muteOnConnect: true,
      video: false,
      fc: false,
      shareFullTextWithBackground: false,
    });
    expect(connectOptionsFromPrefs({ muteOnConnect: false, fc: true, memoryNamespace: 'work', shareFullTextWithBackground: true })).toEqual({
      muteOnConnect: false,
      video: false,
      fc: true,
      shareFullTextWithBackground: true,
      memoryNamespace: 'work',
    });
  });

  it('startSession 读偏好调 connect；已有会话时不重复连', async () => {
    const connect = vi.fn(async () => undefined);
    useInteractionSessionStore.setState({ status: 'idle', connect });
    useSessionPrefs.setState({ muteOnConnect: true, fc: true, memoryNamespace: 'pet-space', shareFullTextWithBackground: true, video: true });
    await startSession();
    expect(connect.mock.calls).toEqual([[{ muteOnConnect: true, video: false, fc: true, shareFullTextWithBackground: true, memoryNamespace: 'pet-space' }]]);
    useInteractionSessionStore.setState({ status: 'connecting' });
    await startSession();
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('会话归属（§8）', () => {
  it('parseLiveState 宽松解析', () => {
    expect(parseLiveState({ active: true, sessionId: 's1', title: '聊天', startedAt: 123 })).toEqual({ active: true, sessionId: 's1', title: '聊天', startedAt: 123 });
    // 跟随用的台账会话号与帧序号：有就带，形状不对不带
    expect(parseLiveState({ active: true, sessionId: 's1', wireSessionId: 'interaction-1-1', seq: 9 })).toEqual({ active: true, sessionId: 's1', wireSessionId: 'interaction-1-1', seq: 9 });
    expect(parseLiveState({ active: true, wireSessionId: 3, seq: 'x' })).toEqual({ active: true });
    expect(parseLiveState({ active: true, sessionId: '', title: 7 })).toEqual({ active: true });
    expect(parseLiveState({ active: false, sessionId: 's1' })).toEqual(INACTIVE_LIVE);
    expect(parseLiveState({ active: 'yes' })).toEqual(INACTIVE_LIVE);
    expect(parseLiveState(null)).toEqual(INACTIVE_LIVE);
  });

  it('fetchLiveState：GET /interaction/live；失败 / 404 按 inactive', async () => {
    api.liveFails = false;
    api.live = { active: true, sessionId: 'main-1' };
    await expect(fetchLiveState()).resolves.toEqual({ active: true, sessionId: 'main-1' });
    api.liveFails = true;
    await expect(fetchLiveState()).resolves.toEqual(INACTIVE_LIVE);
  });

  it('管理 WS 帧分类：interaction.state / prompt.event / delegation.event / 其它', () => {
    expect(classifyAdminFrame(JSON.stringify({ type: 'interaction.state', data: { active: true, sessionId: 's2' } }))).toEqual({
      kind: 'live',
      state: { active: true, sessionId: 's2' },
    });
    expect(classifyAdminFrame({ type: 'interaction.state', data: { active: false } })).toEqual({ kind: 'live', state: INACTIVE_LIVE });
    const prompt = { kind: 'authorize', id: 'p1', taskId: 't1', createdAt: 1, expiresAt: 2, toolName: 'shell', action: '执行命令', reason: '高风险' };
    expect(classifyAdminFrame({ type: 'prompt.event', data: { type: 'opened', prompt } })).toEqual({ kind: 'prompt', event: { type: 'opened', prompt } });
    expect(classifyAdminFrame({ type: 'prompt.event', data: { type: 'weird', prompt } })).toEqual({ kind: 'other' });
    const task = classifyAdminFrame({ type: 'delegation.event', data: { delegationId: 'd1', status: 'cancelled', ts: 5 } });
    expect(task).toMatchObject({ kind: 'delegation', event: { delegationId: 'd1', status: 'cancelled' } });
    expect(classifyAdminFrame({ type: 'hello', msg: 'cpm-harness admin ws' })).toEqual({ kind: 'other' });
    expect(classifyAdminFrame('not json')).toEqual({ kind: 'other' });
  });

  it('管理 WS 帧分类：interaction.frame（旁观帧）→ frame；帧型不在白名单（音频）→ other', () => {
    const data = { wireSessionId: 'interaction-1-1', sessionId: 's2', seq: 12, frame: { type: 'transcript.delta', role: 'assistant', text: '你好', turn: 1 } };
    expect(classifyAdminFrame(JSON.stringify({ type: 'interaction.frame', data }))).toEqual({ kind: 'frame', data });
    expect(classifyAdminFrame({ type: 'interaction.frame', data: { ...data, frame: { type: 'audio.out', pcm: 'AAAA' } } })).toEqual({ kind: 'other' });
    expect(classifyAdminFrame({ type: 'interaction.frame', data: { seq: 1, frame: data.frame } })).toEqual({ kind: 'other' });
  });
});
