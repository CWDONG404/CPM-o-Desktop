/**
 * 桌宠状态机（src/pet/status.ts derivePetStatus；契约 docs/desktop-pet.md §7）全部分支：
 * - 本页没有会话：主面板持有 → listening +「会话进行中（主面板）」（heldByMain，优先于残留报错）；连接层报错 → error；否则 idle；
 * - connecting：store status=connecting，或 backendPhase ∈ {queued, preparing}（排队位置 / 准备中细分文案），优先于报错；
 * - error：session.state.error（按 errorKind 给短文案）或 store.error（连接中途出错）；
 * - WS 已开但会话还没 active → connecting；
 * - 优先级：speaking（播放中）> tool（进行中委派 / lane=tool_call）> thinking（lane=think）> listening（静音时「已静音」）。
 */
import { describe, expect, it } from 'vitest';
import { HELD_BY_MAIN_LABEL, connectingLabel, derivePetStatus, errorLabel, type PetStatusInput } from '../src/pet/status';

const CONNECTED: PetStatusInput = {
  connection: 'connected',
  connectionError: null,
  session: { active: true, backendPhase: 'ready' },
  playing: false,
  liveDelegations: 0,
  lane: 'listen',
  muted: false,
  liveElsewhere: false,
};

const IDLE: PetStatusInput = { ...CONNECTED, connection: 'idle', session: null, lane: undefined };

describe('derivePetStatus：本页没有会话', () => {
  it('什么都没有 → idle「待机」，不持有会话', () => {
    expect(derivePetStatus(IDLE)).toEqual({ status: 'idle', label: '待机', active: false, heldByMain: false });
  });

  it('主面板持有会话 → listening +「会话进行中（主面板）」，heldByMain', () => {
    expect(derivePetStatus({ ...IDLE, liveElsewhere: true })).toEqual({
      status: 'listening',
      label: HELD_BY_MAIN_LABEL,
      active: false,
      heldByMain: true,
    });
    expect(HELD_BY_MAIN_LABEL).toBe('会话进行中（主面板）');
  });

  it('主面板持有优先于本页残留的连接报错', () => {
    expect(derivePetStatus({ ...IDLE, liveElsewhere: true, connectionError: '打不开麦克风：NotAllowedError' }).heldByMain).toBe(true);
  });

  it('连接层报错（麦克风打不开等）→ error，原因原文给 notice', () => {
    expect(derivePetStatus({ ...IDLE, connectionError: '打不开麦克风：NotAllowedError。检查浏览器授权后重试' })).toEqual({
      status: 'error',
      label: '异常',
      errorText: '打不开麦克风：NotAllowedError。检查浏览器授权后重试',
      active: false,
      heldByMain: false,
    });
  });

  it('空白报错不算报错', () => {
    expect(derivePetStatus({ ...IDLE, connectionError: '  ' }).status).toBe('idle');
  });

  it('idle 时上一会话残留的 session / lane / 委派不影响（未连接 → idle）', () => {
    const view = derivePetStatus({ ...IDLE, session: { active: false }, lane: 'tool_call', liveDelegations: 2, playing: true });
    expect(view.status).toBe('idle');
  });
});

describe('derivePetStatus：连接中', () => {
  it('store status=connecting → connecting「连接中」，已持有会话', () => {
    expect(derivePetStatus({ ...CONNECTED, connection: 'connecting', session: null })).toEqual({
      status: 'connecting',
      label: '连接中',
      active: true,
      heldByMain: false,
    });
  });

  it('backendPhase=queued → connecting，带排队位置', () => {
    const view = derivePetStatus({ ...CONNECTED, session: { active: true, backendPhase: 'queued', queuePosition: 3 } });
    expect(view.status).toBe('connecting');
    expect(view.label).toBe('排队中 · 第 3 位');
    expect(derivePetStatus({ ...CONNECTED, session: { active: true, backendPhase: 'queued' } }).label).toBe('排队中');
  });

  it('backendPhase=preparing → connecting「模型准备中」', () => {
    expect(derivePetStatus({ ...CONNECTED, session: { active: true, backendPhase: 'preparing' } })).toMatchObject({ status: 'connecting', label: '模型准备中' });
  });

  it('连接中优先于报错（契约顺序：connecting → error）', () => {
    expect(derivePetStatus({ ...CONNECTED, connection: 'connecting', connectionError: '会话接入连接失败' }).status).toBe('connecting');
  });

  it('WS 已开但还没收到 active=true 的 session.state → connecting', () => {
    expect(derivePetStatus({ ...CONNECTED, session: null }).status).toBe('connecting');
    expect(derivePetStatus({ ...CONNECTED, session: { active: false } }).status).toBe('connecting');
  });

  it('connectingLabel 缺省 / ready → 连接中', () => {
    expect(connectingLabel(undefined)).toBe('连接中');
    expect(connectingLabel('ready')).toBe('连接中');
  });
});

describe('derivePetStatus：异常', () => {
  it('session.state.error → error，按 errorKind 给短文案，原文进 errorText', () => {
    const view = derivePetStatus({
      ...CONNECTED,
      session: { active: false, error: '语音模型通道被占用：已有进行中的语音会话，请先结束它再开始。', errorKind: 'busy' },
    });
    expect(view).toEqual({
      status: 'error',
      label: '通道被占用',
      errorText: '语音模型通道被占用：已有进行中的语音会话，请先结束它再开始。',
      active: true,
      heldByMain: false,
    });
  });

  it('连接中途 store.error（WS onerror）→ error', () => {
    expect(derivePetStatus({ ...CONNECTED, connectionError: '会话接入连接失败' })).toMatchObject({ status: 'error', errorText: '会话接入连接失败' });
  });

  it('报错优先于播放 / 委派', () => {
    expect(derivePetStatus({ ...CONNECTED, session: { active: true, error: '与语音模型的连接已断开', errorKind: 'closed' }, playing: true, liveDelegations: 1 }).status).toBe('error');
  });

  it('errorLabel 各类别', () => {
    expect(errorLabel('unconfigured')).toBe('语音模型未配置');
    expect(errorLabel('busy')).toBe('通道被占用');
    expect(errorLabel('closed')).toBe('连接已断开');
    expect(errorLabel('disabled')).toBe('会话接入已停用');
    expect(errorLabel('unavailable')).toBe('服务未就绪');
    expect(errorLabel('unreachable')).toBe('连接失败');
    expect(errorLabel(undefined)).toBe('异常');
  });
});

describe('derivePetStatus：已连接', () => {
  it('播放中 → speaking（优先于委派与 lane）', () => {
    expect(derivePetStatus({ ...CONNECTED, playing: true, liveDelegations: 2, lane: 'think' })).toMatchObject({ status: 'speaking', label: '说话中' });
  });

  it('有进行中委派 → tool「执行工具」', () => {
    expect(derivePetStatus({ ...CONNECTED, liveDelegations: 1, lane: 'listen' })).toMatchObject({ status: 'tool', label: '执行工具' });
  });

  it('最新 lane=tool_call → tool（即使没有委派记录）', () => {
    expect(derivePetStatus({ ...CONNECTED, lane: 'tool_call' }).status).toBe('tool');
  });

  it('最新 lane=think → thinking', () => {
    expect(derivePetStatus({ ...CONNECTED, lane: 'think' })).toMatchObject({ status: 'thinking', label: '思考中' });
  });

  it('其余 → listening「聆听中」（lane=speak 但没在出声、lane=muted、还没有 unit 都算）', () => {
    for (const lane of ['listen', 'speak', 'muted', undefined] as const) {
      expect(derivePetStatus({ ...CONNECTED, lane })).toEqual({ status: 'listening', label: '聆听中', active: true, heldByMain: false });
    }
  });

  it('静音时 listening 的文案是「已静音」', () => {
    expect(derivePetStatus({ ...CONNECTED, muted: true })).toMatchObject({ status: 'listening', label: '已静音' });
  });

  it('老服务端不带 backendPhase：active=true 即已连接', () => {
    expect(derivePetStatus({ ...CONNECTED, session: { active: true } }).status).toBe('listening');
  });

  it('本页持有会话时忽略会话归属（liveElsewhere 只在 idle 生效）', () => {
    expect(derivePetStatus({ ...CONNECTED, liveElsewhere: true })).toMatchObject({ status: 'listening', heldByMain: false, active: true });
  });
});
