/**
 * 会话归属广播 + 旁观跟随（桌宠，唯一契约 docs/desktop-pet.md §8）：真 admin-server（port 0）+ 测试替身双工回路（只在测试里）：
 * - session bridge 按各 /ws/interaction 连接的下行 session.state 汇总 InteractionLiveState：任一连接 active 即 active，
 *   sessionId / title / startedAt 取最近一次进入 active 的那条连接（帧里没带 startedAt 时取该连接建立的时刻）；
 *   连接关闭 / 上行 session.end 即视为该连接已结束；active=false 时不带其余字段；active 时另带持有连接的 wireSessionId 与最近 seq；
 * - 只在汇总值变化时回调 onLiveChange、推管理 WS `/ws` 帧 {type:'interaction.state', data}（backendPhase / muted / seq 之类的变化不推）；
 *   管理 WS 连上即在 hello 之后补发一帧当前归属快照；
 * - 旁观跟随：持有连接每下发一帧白名单消息（不含 audio.out / prompt.* / client.location.request）即广播
 *   {type:'interaction.frame', data:{wireSessionId, sessionId?, seq, frame}} 给全部管理 WS 客户端，seq 单调且 = 台账 ordinal
 *   （没接台账时连接内自增）；
 * - GET /api/v1/interaction/live 返回当前值（ApiResponse 壳）；
 * - 回调抛错不影响会话帧转发；关停整栈时归属清零。
 */
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  INTERACTION_OBSERVER_FRAME_TYPES,
  INTERACTION_WS_PATH,
  WS_MSG_INTERACTION_FRAME,
  WS_MSG_INTERACTION_STATE,
  interactionFrameMessageSchema,
  interactionLiveStateSchema,
  type InteractionClientMessage,
  type InteractionDuplex,
  type InteractionFrameMessage,
  type InteractionLiveState,
  type InteractionServerMessage,
  type WireEventRecord,
  type WireLedgerGateway,
} from '@cpmo/protocol';
import { createAdminServer, type AdminServer } from '../src/index';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(10);
  }
}

/** 归属里与「是哪个会话」有关的部分（wireSessionId / seq 是跟随用的附加字段，单独断言）。 */
function identity(state: InteractionLiveState): InteractionLiveState {
  const { wireSessionId: _wire, seq: _seq, ...rest } = state;
  return rest;
}

/** 测试替身：由用例直接推下行帧，记下收到的上行帧。 */
class ScriptedDuplex implements InteractionDuplex {
  readonly received: InteractionClientMessage[] = [];
  stopped = 0;
  private listener: ((message: InteractionServerMessage) => void) | undefined;
  handleClientMessage(message: InteractionClientMessage): void {
    this.received.push(message);
  }
  onMessage(listener: (message: InteractionServerMessage) => void): void {
    this.listener = listener;
  }
  start(): void {}
  stop(): void {
    this.stopped += 1;
  }
  emit(message: InteractionServerMessage): void {
    this.listener?.(message);
  }
  state(active: boolean, extra: Partial<Extract<InteractionServerMessage, { type: 'session.state' }>> = {}): void {
    this.emit({ type: 'session.state', active, muted: false, ...extra });
  }
}

/** 媒体帧按秒聚合（真台账不为它们落独立行）。 */
const WIRE_MEDIA_TYPES = ['audio.chunk', 'audio.out', 'video.frame'];

/** 内存台账：record 按会话分配单调 ordinal 并返回行；listEvents 支持 direction / eventType / sinceOrdinal / limit。 */
function memoryWireGateway(): { gateway: WireLedgerGateway; rows: WireEventRecord[] } {
  const rows: WireEventRecord[] = [];
  const ordinals = new Map<string, number>();
  const gateway: WireLedgerGateway = {
    record: (input) => {
      const eventType = input.eventType ?? (input.payload as { type?: string }).type ?? 'unknown';
      if (WIRE_MEDIA_TYPES.includes(eventType)) return undefined;
      const ordinal = (ordinals.get(input.sessionId) ?? 0) + 1;
      ordinals.set(input.sessionId, ordinal);
      const row: WireEventRecord = {
        id: rows.length + 1,
        sessionId: input.sessionId,
        generation: 1,
        ordinal,
        direction: input.direction,
        eventType,
        eventJson: JSON.stringify(input.payload),
        sizeBytes: 0,
        createdAt: input.ts ?? Date.now(),
      };
      rows.push(row);
      return row;
    },
    listSessions: () => [],
    findSessionByCoreId: () => undefined,
    listEvents: (filter) =>
      rows
        .filter(
          (row) =>
            row.sessionId === filter.sessionId &&
            (filter.direction === undefined || row.direction === filter.direction) &&
            (filter.eventType === undefined || row.eventType === filter.eventType) &&
            (filter.sinceOrdinal === undefined || row.ordinal > filter.sinceOrdinal),
        )
        .slice(0, filter.limit ?? 500),
    stats: (sessionId) => ({ sessionId, eventCount: 0, upCount: 0, downCount: 0, totalBytes: 0, byEventType: {}, byGeneration: [], firstAt: 0, lastAt: 0 }),
  };
  return { gateway, rows };
}

const servers: AdminServer[] = [];
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
});

/** 一条管理 WS 客户端的观测面。 */
interface AdminClient {
  socket: WebSocket;
  /** 全部帧类型（按序）。 */
  types: string[];
  /** hello 之后紧接着补发的那帧归属快照。 */
  initial: InteractionLiveState | undefined;
  /** 之后推送的 interaction.state（按序；不含连上时的快照）。 */
  pushed: InteractionLiveState[];
  /** 收到的 interaction.frame（按序）。 */
  frames: InteractionFrameMessage[];
}

async function openAdminWs(port: number): Promise<AdminClient> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(socket);
  const client: AdminClient = { socket, types: [], initial: undefined, pushed: [], frames: [] };
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw)) as { type: string; data?: unknown };
    client.types.push(frame.type);
    if (frame.type === WS_MSG_INTERACTION_STATE) {
      const state = interactionLiveStateSchema.strict().parse(frame.data);
      if (client.initial === undefined) client.initial = state;
      else client.pushed.push(state);
    } else if (frame.type === WS_MSG_INTERACTION_FRAME) {
      client.frames.push(interactionFrameMessageSchema.parse(frame.data));
    }
  });
  await waitFor('管理 WS hello + 归属快照', () => (client.initial !== undefined ? true : undefined));
  expect(client.types.slice(0, 2)).toEqual(['hello', WS_MSG_INTERACTION_STATE]);
  return client;
}

interface Harness extends AdminClient {
  admin: AdminServer;
  duplexes: ScriptedDuplex[];
  /** onLiveChange 回调收到的值（按序）。 */
  changes: InteractionLiveState[];
  /** onFrame 回调收到的值（按序）。 */
  frameCallbacks: InteractionFrameMessage[];
  wire: ReturnType<typeof memoryWireGateway> | undefined;
  live(): Promise<InteractionLiveState>;
  /** 开一条交互连接，等服务端为它建好回路；返回回路与客户端，以及连接前后的时刻（startedAt 兜底的取值区间）。 */
  connect(): Promise<{ duplex: ScriptedDuplex; client: WebSocket; before: number; after: number }>;
}

async function startHarness(options: { onLiveChange?: (state: InteractionLiveState) => void; wire?: boolean } = {}): Promise<Harness> {
  const duplexes: ScriptedDuplex[] = [];
  const changes: InteractionLiveState[] = [];
  const frameCallbacks: InteractionFrameMessage[] = [];
  const wire = options.wire === true ? memoryWireGateway() : undefined;
  const admin = await createAdminServer(0, {
    host: '127.0.0.1',
    ...(wire !== undefined ? { wire: wire.gateway } : {}),
    createDuplex: () => {
      const duplex = new ScriptedDuplex();
      duplexes.push(duplex);
      return duplex;
    },
    onLiveChange: (state) => {
      changes.push(state);
      options.onLiveChange?.(state);
    },
    onFrame: (frame) => {
      frameCallbacks.push(frame);
    },
  });
  servers.push(admin);
  const adminWs = await openAdminWs(admin.port);
  return {
    ...adminWs,
    admin,
    duplexes,
    changes,
    frameCallbacks,
    wire,
    live: async () => {
      const response = await fetch(`http://127.0.0.1:${admin.port}/api/v1/interaction/live`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { code: number; msg: string; data: unknown };
      expect(body.code).toBe(0);
      return interactionLiveStateSchema.strict().parse(body.data);
    },
    connect: async () => {
      const count = duplexes.length;
      const before = Date.now();
      const client = new WebSocket(`http://127.0.0.1:${admin.port}${INTERACTION_WS_PATH}`.replace('http', 'ws'));
      sockets.push(client);
      await new Promise<void>((resolve, reject) => client.once('open', () => resolve()).once('error', reject));
      const after = Date.now();
      const duplex = await waitFor('服务端建回路', () => duplexes[count]);
      return { duplex, client, before, after };
    },
  };
}

describe('会话归属汇总 → onLiveChange / 管理 WS interaction.state / GET /interaction/live', () => {
  it('单连接：未开始 = 不活跃；active 推一次（带 sessionId / startedAt / wireSessionId），只变 backendPhase / muted 不推，标题变了再推；断连即不活跃', async () => {
    const h = await startHarness();
    expect(h.initial).toEqual({ active: false }); // 连上时的快照：还没有会话
    expect(await h.live()).toEqual({ active: false });
    const { duplex, client } = await h.connect();
    duplex.state(false); // 还没开始（或被拒）：本来就不活跃
    expect(h.changes).toEqual([]);

    duplex.state(true, { sessionId: 'sess-a', startedAt: 1_000, backendPhase: 'preparing' });
    const first = { active: true, sessionId: 'sess-a', startedAt: 1_000 };
    expect(h.changes.map(identity)).toEqual([first]);
    expect(h.changes[0]?.wireSessionId).toMatch(/^interaction-\d+-\d+$/);
    await waitFor('推送 active', () => (h.pushed.length === 1 ? true : undefined));
    expect(h.pushed.map(identity)).toEqual([first]);
    expect(identity(await h.live())).toEqual(first);

    duplex.state(true, { sessionId: 'sess-a', startedAt: 1_000, backendPhase: 'ready' });
    duplex.state(true, { sessionId: 'sess-a', startedAt: 1_000, muted: true });
    duplex.emit({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1 } as InteractionServerMessage);
    expect(h.changes).toHaveLength(1);

    duplex.state(true, { sessionId: 'sess-a', startedAt: 1_000, title: '查天气' }); // 自动起名
    const titled = { active: true, sessionId: 'sess-a', title: '查天气', startedAt: 1_000 };
    expect(identity(h.changes.at(-1)!)).toEqual(titled);

    client.close();
    await waitFor('断连 → 不活跃', () => (h.changes.length === 3 ? true : undefined));
    expect(h.changes.at(-1)).toEqual({ active: false });
    await waitFor('推送 inactive', () => (h.pushed.length === 3 ? true : undefined));
    expect(h.pushed.map(identity)).toEqual([first, titled, { active: false }]);
    expect(await h.live()).toEqual({ active: false });
    expect(duplex.stopped).toBeGreaterThan(0);
  });

  it('coding 前台发起的会话：live 带 surface=coding（coding 前台只跟随自己的会话）；原管理界面的会话不带', async () => {
    const h = await startHarness();
    const coding = await h.connect();
    coding.duplex.state(true, { sessionId: 'sess-c', startedAt: 1_000, surface: 'coding' });
    expect(identity(h.changes.at(-1)!)).toEqual({ active: true, sessionId: 'sess-c', startedAt: 1_000, surface: 'coding' });
    expect((await h.live()).surface).toBe('coding');
    coding.client.close();
    await waitFor('coding 会话断连', () => (h.changes.at(-1)?.active === false ? true : undefined));
    const plain = await h.connect();
    plain.duplex.state(true, { sessionId: 'sess-p', startedAt: 2_000 });
    expect(identity(h.changes.at(-1)!)).toEqual({ active: true, sessionId: 'sess-p', startedAt: 2_000 });
    expect((await h.live()).surface).toBeUndefined();
  });

  it('会话中途报错（active:false + error）即不活跃；上行 session.end 当场算结束，不等断连；帧照常转发给浏览器', async () => {
    const h = await startHarness();
    const { duplex, client } = await h.connect();
    const frames: InteractionServerMessage[] = [];
    client.on('message', (raw) => frames.push(JSON.parse(String(raw)) as InteractionServerMessage));

    duplex.state(true, { sessionId: 's1', startedAt: 5 });
    duplex.state(false, { error: '与语音模型的连接已断开', errorKind: 'closed' });
    expect(h.changes.map(identity)).toEqual([{ active: true, sessionId: 's1', startedAt: 5 }, { active: false }]);

    duplex.state(true, { sessionId: 's2', startedAt: 9 }); // 同一连接再开（测试替身允许）
    client.send(JSON.stringify({ type: 'session.end', keepBackground: true }));
    await waitFor('回路收到 session.end', () => (duplex.received.some((m) => m.type === 'session.end') ? true : undefined));
    expect(h.changes.at(-1)).toEqual({ active: false });
    expect(h.changes).toHaveLength(4);
    expect(client.readyState).toBe(WebSocket.OPEN); // 连接还在：归属是按 session.end 收的
    await waitFor('浏览器收到三帧 session.state', () => (frames.length === 3 ? true : undefined));
    expect(frames.map((frame) => frame.type)).toEqual(['session.state', 'session.state', 'session.state']);
  });

  it('多连接：任一 active 即 active，取最近一次进入 active 的那条；被拒（busy）的连接不影响；帧里没 startedAt 取连接建立时刻', async () => {
    const h = await startHarness();
    const a = await h.connect();
    a.duplex.state(true, { sessionId: 'main', startedAt: 111, title: '主面板会话' });
    const mainState = { active: true, sessionId: 'main', title: '主面板会话', startedAt: 111 };
    expect(h.changes.map(identity)).toEqual([mainState]);

    // 桌宠想开第二个会话：单 O5 通道被占用 → busy（active:false）——汇总不变，不回调
    const b = await h.connect();
    b.duplex.state(false, { error: '语音模型通道被占用', errorKind: 'busy' });
    expect(h.changes).toHaveLength(1);

    // 后进入 active 的连接（帧里没带 startedAt）：汇总取它，startedAt = 它建立的时刻，wireSessionId 换成它的
    b.duplex.state(true, { sessionId: 'pet' });
    const petState = h.changes.at(-1)!;
    expect(petState).toMatchObject({ active: true, sessionId: 'pet' });
    expect(petState.title).toBeUndefined();
    expect(petState.startedAt).toBeGreaterThanOrEqual(b.before);
    expect(petState.startedAt).toBeLessThanOrEqual(b.after);
    expect(petState.wireSessionId).not.toBe(h.changes[0]?.wireSessionId);
    // 先进入 active 的那条再变（标题）：汇总仍取后来的那条，不回调
    a.duplex.state(true, { sessionId: 'main', startedAt: 111, title: '改了名' });
    expect(h.changes).toHaveLength(2);

    // 后来的那条断开 → 回落到仍在线的 main（带它最新的标题）
    b.client.close();
    await waitFor('回落到 main', () => (h.changes.length === 3 ? true : undefined));
    expect(identity(h.changes.at(-1)!)).toEqual({ ...mainState, title: '改了名' });
    expect(identity(await h.live())).toEqual({ ...mainState, title: '改了名' });

    a.client.close();
    await waitFor('全部断开', () => (h.changes.length === 4 ? true : undefined));
    expect(h.changes.at(-1)).toEqual({ active: false });
    await waitFor('推送与回调一致', () => (h.pushed.length === 4 ? true : undefined));
    expect(h.pushed).toEqual(h.changes);
  });

  it('onLiveChange 抛错：吞掉，会话帧照常转发，管理 WS 照常推送；关停整栈时归属清零', async () => {
    const h = await startHarness({
      onLiveChange: () => {
        throw new Error('观察者坏了');
      },
    });
    const { duplex, client } = await h.connect();
    const frames: InteractionServerMessage[] = [];
    client.on('message', (raw) => frames.push(JSON.parse(String(raw)) as InteractionServerMessage));
    duplex.state(true, { sessionId: 'x', startedAt: 1 });
    duplex.emit({ type: 'transcript.delta', role: 'assistant', text: '你好' } as InteractionServerMessage);
    await waitFor('浏览器收到两帧', () => (frames.length === 2 ? true : undefined));
    expect(frames.map((frame) => frame.type)).toEqual(['session.state', 'transcript.delta']);
    await waitFor('管理 WS 推送', () => (h.pushed.length === 1 ? true : undefined));
    expect(h.pushed.map(identity)).toEqual([{ active: true, sessionId: 'x', startedAt: 1 }]);

    const admin = servers.pop()!;
    await admin.close();
    expect(h.changes.at(-1)).toEqual({ active: false });
    expect(duplex.stopped).toBeGreaterThan(0);
  });
});

describe('旁观跟随：interaction.frame 广播（docs/desktop-pet.md §8）', () => {
  it('两个管理 WS 客户端都收到白名单帧（audio.out / prompt.request 不收），seq 单调且 = 台账 ordinal；/interaction/live 带 wireSessionId / seq；断连后 active:false', async () => {
    const h = await startHarness({ wire: true });
    const other = await openAdminWs(h.admin.port);
    const { duplex, client } = await h.connect();
    duplex.state(true, { sessionId: 'core-1', startedAt: 10 });
    duplex.emit({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1 });
    duplex.emit({ type: 'audio.out', pcm: 'AAAA', turn: 1 });
    duplex.emit({ type: 'transcript.delta', role: 'assistant', text: '你好', turn: 1 });
    duplex.emit({ type: 'prompt.request', prompt: {} } as unknown as InteractionServerMessage);
    duplex.emit({ type: 'transcript.think', phase: 'begin', text: '' });
    duplex.emit({ type: 'unit.tick', unitIndex: 2, lane: 'speak', ts: 2 });
    const expectedTypes = ['session.state', 'unit.tick', 'transcript.delta', 'transcript.think', 'unit.tick'];
    await waitFor('两个客户端都收齐', () => (h.frames.length === 5 && other.frames.length === 5 ? true : undefined));
    expect(h.frames.map((frame) => frame.frame.type)).toEqual(expectedTypes);
    expect(other.frames).toEqual(h.frames);
    expect(h.frameCallbacks).toEqual(h.frames);
    for (const frame of h.frames) expect(INTERACTION_OBSERVER_FRAME_TYPES).toContain(frame.frame.type);

    // seq 严格递增，且等于台账里对应 down 行的 ordinal（上行帧也占 ordinal，所以 seq 不连续是正常的）
    const seqs = h.frames.map((frame) => frame.seq);
    for (let i = 1; i < seqs.length; i += 1) expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    const wireSessionId = h.frames[0]!.wireSessionId;
    expect(wireSessionId).toMatch(/^interaction-\d+-\d+$/);
    expect(h.frames.every((frame) => frame.wireSessionId === wireSessionId)).toBe(true);
    // 归属先更新再广播：首帧 session.state 自己就带着 core 会话号
    expect(h.frames.every((frame) => frame.sessionId === 'core-1')).toBe(true);
    const response = await fetch(`http://127.0.0.1:${h.admin.port}/api/v1/wire/events?sessionId=${encodeURIComponent(wireSessionId)}&direction=down`);
    const body = (await response.json()) as { code: number; data: WireEventRecord[] };
    expect(body.code).toBe(0);
    const observable = body.data.filter((row) => (INTERACTION_OBSERVER_FRAME_TYPES as readonly string[]).includes(row.eventType));
    expect(observable.map((row) => row.ordinal)).toEqual(seqs);
    expect(observable.map((row) => row.eventType)).toEqual(expectedTypes);
    // 音频既不广播也不落独立行（台账按秒聚合）
    expect(body.data.some((row) => row.eventType === 'audio.out')).toBe(false);

    const live = await h.live();
    expect(live).toEqual({ active: true, sessionId: 'core-1', startedAt: 10, wireSessionId, seq: seqs.at(-1) });
    // seq 随帧变化不触发 interaction.state 推送：只推过一次 active
    expect(h.pushed).toHaveLength(1);
    expect(h.pushed[0]).toMatchObject({ active: true, sessionId: 'core-1', wireSessionId });

    client.close();
    await waitFor('断连 → 不活跃', () => (h.pushed.length === 2 ? true : undefined));
    expect(h.pushed.at(-1)).toEqual({ active: false });
    expect(await h.live()).toEqual({ active: false });
  });

  it('没接台账：seq 连接内自增仍单调；换一条持有连接 seq 从头数、wireSessionId 换新', async () => {
    const h = await startHarness();
    const a = await h.connect();
    a.duplex.state(true, { sessionId: 'core-a' });
    a.duplex.emit({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1 });
    a.duplex.emit({ type: 'audio.out', pcm: 'AAAA' });
    a.duplex.emit({ type: 'unit.tick', unitIndex: 2, lane: 'listen', ts: 2 });
    await waitFor('三帧', () => (h.frames.length === 3 ? true : undefined));
    expect(h.frames.map((frame) => frame.seq)).toEqual([1, 2, 3]);
    expect(identity(await h.live())).toMatchObject({ active: true, sessionId: 'core-a' });
    expect((await h.live()).seq).toBe(3);
    a.client.close();
    await waitFor('a 断开', () => (h.pushed.length === 2 ? true : undefined));

    const b = await h.connect();
    b.duplex.state(true, { sessionId: 'core-b' });
    await waitFor('b 首帧', () => (h.frames.length === 4 ? true : undefined));
    expect(h.frames[3]).toMatchObject({ seq: 1, sessionId: 'core-b' });
    expect(h.frames[3]!.wireSessionId).not.toBe(h.frames[0]!.wireSessionId);
  });

  it('管理 WS 晚连上：hello 之后立刻拿到当前归属快照（带 wireSessionId / seq），不用等 GET', async () => {
    const h = await startHarness();
    const { duplex } = await h.connect();
    duplex.state(true, { sessionId: 'core-x', startedAt: 7 });
    duplex.emit({ type: 'unit.tick', unitIndex: 1, lane: 'listen', ts: 1 });
    await waitFor('两帧', () => (h.frames.length === 2 ? true : undefined));
    const late = await openAdminWs(h.admin.port);
    expect(late.initial).toEqual({ active: true, sessionId: 'core-x', startedAt: 7, wireSessionId: h.frames[0]!.wireSessionId, seq: 2 });
    expect(late.frames).toEqual([]); // 晚来的不补历史帧（历史靠 GET /wire/events?sinceOrdinal）
    duplex.emit({ type: 'unit.tick', unitIndex: 2, lane: 'speak', ts: 2 });
    await waitFor('晚来的也收到新帧', () => (late.frames.length === 1 ? true : undefined));
    expect(late.frames[0]).toMatchObject({ seq: 3, frame: { type: 'unit.tick', unitIndex: 2 } });
  });
});
