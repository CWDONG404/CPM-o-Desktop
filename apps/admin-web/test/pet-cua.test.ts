/**
 * 桌宠「只操作电脑」模式（pet.mode='cua'；src/pet/cua.ts、store/interactionSession 的 surface / subscribeCuaEvents）：
 * - 与 @cpmo/protocol 一致：/ws/cua 路径、上行两种文本帧过得了 cuaClientMessageSchema（前端写死的镜像，防漂移）；
 * - 可用性：parseCuaStatus 宽松解析；cuaStartBlocker 按插件开关 / 指令模式模型 / asr 本机模型 / 辅助功能权限 / 辅助进程挡开始，
 *   o5 路线不看 asrReady，辅助进程还没拉起过（没有 reason）不挡；
 * - reduceCuaEvent：临时字 → 定稿 → 规划 → 逐步动作（同一步原位更新）→ 收尾（还在跑的记为跳过）；换指令 id 从新视图开始；
 *   cuaViewSettled / cuaPetStatus / deriveCuaPetStatus / cuaCaption；
 * - CuaAudioLink（假 socket / 假麦克风）：连接与麦克风并行起，开了才发 PCM；下行帧回调；cancel / text 发文本帧；
 *   stop 同步放掉麦克风与连接；服务端没开就关 = 带原因结束；麦克风权限被拒 = 带原因结束并关连接；
 * - 菜单：带 mode 才出「模式」子菜单（radio），原生弹菜单参数带 mode；不带 = 与原来逐项一致；
 * - store 真链路（假 WebSocket）：connect 带 surface='cua' → session.start.options.surface；下行 cua.event 交给订阅者、不进转写。
 * 本仓前端测试没有 DOM：store 依赖载入时碰 window / localStorage，载入前摆最小桩；麦克风 / 播放器换桩。
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as protocol from '@cpmo/protocol';
import type { CuaEvent } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', search: '' },
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
  };
});

vi.mock('../src/utils/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/audio')>();
  return {
    ...actual,
    createMicCapture: vi.fn(async () => ({ readLevel: () => 0, close: () => undefined })),
    PcmPlayer: class {
      enqueue(): void {}
      clear(): void {}
      close(): void {}
      isPlaying(): boolean {
        return false;
      }
      outputLevel(): number {
        return 0;
      }
    },
  };
});
vi.mock('../src/api/http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/api/http')>()),
  apiGet: vi.fn(async () => []),
}));

import {
  CUA_MSG_CANCEL,
  CUA_MSG_TEXT,
  CUA_WS_PATH,
  CuaAudioLink,
  EMPTY_CUA_VIEW,
  cuaCaption,
  cuaPetStatus,
  cuaSocketUrl,
  cuaStartBlocker,
  cuaDoneText,
  cuaViewSettled,
  currentCuaLocale,
  deriveCuaPetStatus,
  parseCuaFrame,
  parseCuaStatus,
  reduceCuaEvent,
  type CuaSocket,
  type CuaStatus,
  type CuaView,
} from '../src/pet/cua';
import { useLocaleStore } from '../src/i18n/locale';
import { buildPetMenu, createPetShell, type PetMenuArgs, type PetMenuItem } from '../src/pet/shell';
import type { PetStatusView } from '../src/pet/status';
import type { WakeMic } from '../src/pet/wake';
import { subscribeCuaEvents, useInteractionSessionStore } from '../src/store/interactionSession';

// ─── 契约常量 ────────────────────────────────────────────────

describe('与 @cpmo/protocol 一致', () => {
  it('通道路径与上行帧', () => {
    expect(CUA_WS_PATH).toBe(protocol.CUA_WS_PATH);
    expect(protocol.cuaClientMessageSchema.safeParse({ type: CUA_MSG_CANCEL }).success).toBe(true);
    expect(protocol.cuaClientMessageSchema.safeParse({ type: CUA_MSG_TEXT, text: '打开微信' }).success).toBe(true);
    expect(protocol.SESSION_SURFACES).toContain('cua');
  });

  it('parseCuaFrame 解析出的帧过得了 cuaEventSchema；认不出的丢掉', () => {
    const frame = parseCuaFrame(JSON.stringify({ type: 'cua.event', kind: 'action', commandId: 'c1', step: 1, action: 'open_app', status: 'running', label: '打开 微信', ts: 1, extra: 'x' }));
    expect(frame).toEqual({ type: 'cua.event', kind: 'action', commandId: 'c1', step: 1, action: 'open_app', status: 'running', label: '打开 微信', ts: 1 });
    expect(protocol.cuaEventSchema.safeParse(frame).success).toBe(true);
    expect(parseCuaFrame(JSON.stringify({ type: 'cua.event', kind: 'nope', ts: 1 }))).toBeUndefined();
    expect(parseCuaFrame('not json')).toBeUndefined();
    expect(parseCuaFrame(new ArrayBuffer(4))).toBeUndefined();
  });
});

// ─── 可用性 ──────────────────────────────────────────────────

const READY: CuaStatus = { enabled: true, route: 'asr', helper: true, accessibility: true, llmConfigured: true, asrReady: true };

describe('可用性', () => {
  it('parseCuaStatus：宽松解析，缺字段按不可用、route 认不出按 asr', () => {
    expect(parseCuaStatus({ enabled: true, route: 'o5', helper: true, accessibility: null, llmConfigured: true, asrReady: false, reason: '本机语音模型缺失' })).toEqual({
      enabled: true,
      route: 'o5',
      helper: true,
      accessibility: null,
      llmConfigured: true,
      asrReady: false,
      reason: '本机语音模型缺失',
    });
    expect(parseCuaStatus(null)).toEqual({ enabled: false, route: 'asr', helper: false, accessibility: null, llmConfigured: false, asrReady: false });
  });

  it('cuaStartBlocker：逐项挡开始，优先用服务端原因', () => {
    expect(cuaStartBlocker(READY)).toBeUndefined();
    expect(cuaStartBlocker({ ...READY, enabled: false })).toMatch(/没有开启/);
    expect(cuaStartBlocker({ ...READY, llmConfigured: false, reason: '指令模式模型未配置 API Key' })).toBe('指令模式模型未配置 API Key');
    expect(cuaStartBlocker({ ...READY, asrReady: false, reason: '本机语音模型缺失' })).toBe('本机语音模型缺失');
    // o5 路线不用本机语音模型
    expect(cuaStartBlocker({ ...READY, route: 'o5', asrReady: false })).toBeUndefined();
    expect(cuaStartBlocker({ ...READY, accessibility: false })).toMatch(/辅助功能/);
    expect(cuaStartBlocker({ ...READY, helper: false, reason: '找不到辅助进程' })).toBe('找不到辅助进程');
    // 辅助进程还没拉起过、也没报错：不挡（服务端执行时会拉起）
    expect(cuaStartBlocker({ ...READY, helper: false, accessibility: null })).toBeUndefined();
  });
});

// ─── 视图 ────────────────────────────────────────────────────

function ev(kind: CuaEvent['kind'], extra: Partial<CuaEvent> = {}): CuaEvent {
  return { type: 'cua.event', kind, ts: 1, ...extra };
}

function run(events: CuaEvent[], from: CuaView = EMPTY_CUA_VIEW): CuaView {
  return events.reduce(reduceCuaEvent, from);
}

describe('reduceCuaEvent', () => {
  it('临时字 → 定稿 → 规划 → 逐步动作 → 收尾', () => {
    let view = run([ev('ready'), ev('speech_start'), ev('partial', { text: '打开' }), ev('partial', { text: '打开微信' })]);
    expect(view).toMatchObject({ hearing: true, partial: '打开微信' });
    expect(cuaPetStatus('listening', view).label).toBe('听写中');
    view = run([ev('command', { commandId: 'c1', text: '打开微信' }), ev('planning', { commandId: 'c1' })], view);
    expect(view).toMatchObject({ commandId: 'c1', command: '打开微信', planning: true, hearing: false, steps: [] });
    expect(view.partial).toBeUndefined();
    expect(cuaPetStatus('listening', view)).toEqual({ status: 'thinking', label: '规划中' });
    view = run([ev('action', { commandId: 'c1', step: 1, action: 'open_app', status: 'running', label: '打开 微信' })], view);
    expect(view.planning).toBe(false);
    expect(view.steps).toEqual([{ step: 1, label: '打开 微信', status: 'running' }]);
    expect(cuaPetStatus('listening', view)).toEqual({ status: 'tool', label: '执行中' });
    expect(cuaCaption(view)).toBe('打开 微信…');
    expect(cuaViewSettled(view)).toBe(false);
    view = run(
      [
        ev('action', { commandId: 'c1', step: 1, status: 'done', label: '打开 微信' }),
        ev('action', { commandId: 'c1', step: 2, action: 'click', status: 'failed', message: '找不到按钮' }),
        ev('done', { commandId: 'c1', ok: false, message: '第 2 步失败' }),
      ],
      view,
    );
    expect(view.steps).toEqual([
      { step: 1, label: '打开 微信', status: 'done' },
      { step: 2, label: '点击', status: 'failed', message: '找不到按钮' },
    ]);
    expect(view.done).toEqual({ ok: false, message: '第 2 步失败' });
    expect(cuaViewSettled(view)).toBe(true);
    expect(cuaCaption(view)).toBe('✗ 点击没做成：找不到按钮');
    expect(cuaDoneText(view)).toBe('没能完成');
  });

  it('桌宠只显示动作类别，不显示坐标 / 文字 / 网址；成功收尾只说完成', () => {
    let view = run([
      ev('command', { commandId: 'c1', text: '搜一下伍佰' }),
      ev('action', { commandId: 'c1', step: 1, action: 'mouse.click', status: 'running', label: '点击 (680, 131)' }),
    ]);
    expect(cuaCaption(view)).toBe('点击…');
    view = run(
      [
        ev('action', { commandId: 'c1', step: 1, status: 'done', label: '点击 (680, 131)' }),
        ev('action', { commandId: 'c1', step: 2, action: 'key.type', status: 'done', label: '输入「伍佰」' }),
        ev('done', { commandId: 'c1', ok: true, message: '已完成：点击 (680, 131)，输入「伍佰」' }),
      ],
      view,
    );
    expect(view.steps.map((step) => step.label)).toEqual(['点击', '输入文字']);
    expect(cuaCaption(view)).toBe('✓ 完成');
    const failed = run([
      ev('command', { commandId: 'c2', text: 'x' }),
      ev('action', { commandId: 'c2', step: 1, action: 'ui.press', status: 'failed', label: '点击 「开始录制」', message: '界面上没找到要操作的元素' }),
      ev('done', { commandId: 'c2', ok: false, message: '「点击 「开始录制」」没做成：界面上没找到要操作的元素' }),
    ]);
    expect(cuaCaption(failed)).toBe('✗ 点击没做成：界面上没找到要操作的元素');
  });

  it('收尾时还在跑的步骤记为跳过；新一句开口清掉已收尾的', () => {
    let view = run([ev('command', { commandId: 'c1', text: '关掉' }), ev('action', { commandId: 'c1', step: 1, status: 'running', label: '关闭窗口' }), ev('done', { commandId: 'c1', ok: false })]);
    expect(view.steps[0]?.status).toBe('skipped');
    view = reduceCuaEvent(view, ev('speech_start'));
    expect(view).toEqual({ ...EMPTY_CUA_VIEW, hearing: true });
  });

  it('换了指令 id 的事件从新视图开始；ask / error 告一段落', () => {
    const first = run([ev('command', { commandId: 'c1', text: 'A' }), ev('action', { commandId: 'c1', step: 1, status: 'done', label: 'a' })]);
    const second = reduceCuaEvent(first, ev('action', { commandId: 'c2', step: 1, status: 'running', label: 'b' }));
    expect(second).toMatchObject({ commandId: 'c2', steps: [{ step: 1, label: 'b', status: 'running' }] });
    expect(second.command).toBeUndefined();
    const asked = reduceCuaEvent(first, ev('ask', { commandId: 'c1', message: '发给谁？' }));
    expect(asked.ask).toBe('发给谁？');
    expect(cuaViewSettled(asked)).toBe(true);
    const failed = reduceCuaEvent(EMPTY_CUA_VIEW, ev('error', { message: '辅助进程不可用' }));
    expect(failed.error).toBe('辅助进程不可用');
    expect(cuaCaption(failed)).toBe('辅助进程不可用');
    expect(reduceCuaEvent(first, ev('ready'))).toBe(first);
  });

  it('o5 live：同一会话级 commandId 下多步累积、say 显示、done 后收尾', () => {
    const cid = 'live-session-1';
    let view = run([
      ev('action', { commandId: cid, route: 'o5', step: 1, action: 'click', status: 'running', label: '点击 「微信」' }),
      ev('action', { commandId: cid, step: 1, status: 'done', label: '点击 「微信」' }),
      ev('action', { commandId: cid, step: 2, action: 'type', status: 'running', label: '输入「你好」' }),
    ]);
    expect(view.commandId).toBe(cid);
    expect(view.steps).toEqual([
      { step: 1, label: '点击', status: 'done' },
      { step: 2, label: '输入文字', status: 'running' },
    ]);
    expect(cuaPetStatus('listening', view)).toEqual({ status: 'tool', label: '执行中' });
    expect(cuaViewSettled(view)).toBe(false);

    // 同一步结束帧不带 action 时沿用已有类别；失败带原因；say 正常显示
    view = run(
      [
        ev('action', { commandId: cid, step: 2, status: 'failed', message: '找不到输入框' }),
        ev('say', { commandId: cid, route: 'o5', text: '没找到输入框，先点开聊天窗口' }),
      ],
      view,
    );
    expect(view.steps).toEqual([
      { step: 1, label: '点击', status: 'done' },
      { step: 2, label: '输入文字', status: 'failed', message: '找不到输入框' },
    ]);
    expect(view.say).toBe('没找到输入框，先点开聊天窗口');
    expect(cuaCaption(view)).toBe('没找到输入框，先点开聊天窗口');
    // 还没 done：不进入收起计时
    expect(cuaViewSettled(view)).toBe(false);

    // 会话关闭时收到一次 done：收尾（还在跑的步骤记跳过）+ settled
    const running = run([ev('action', { commandId: cid, step: 3, action: 'scroll', status: 'running' })], view);
    expect(cuaViewSettled(running)).toBe(false);
    const finished = reduceCuaEvent(running, ev('done', { commandId: cid, route: 'o5', ok: true }));
    expect(finished.steps.map((step) => step.status)).toEqual(['done', 'failed', 'skipped']);
    expect(finished.done).toEqual({ ok: true });
    expect(cuaViewSettled(finished)).toBe(true);
  });

  it('deriveCuaPetStatus：主面板持有 / 会话报错 / o5 连接中沿用语音对话状态机，其余按通道 + 进度', () => {
    const idle: PetStatusView = { status: 'idle', label: '待机', active: false, heldByMain: false };
    expect(deriveCuaPetStatus(idle, 'off', undefined, EMPTY_CUA_VIEW)).toEqual({ status: 'idle', label: '待机 · 点我说指令', active: false, heldByMain: false });
    expect(deriveCuaPetStatus(idle, 'checking', undefined, EMPTY_CUA_VIEW)).toMatchObject({ status: 'connecting', active: true });
    expect(deriveCuaPetStatus(idle, 'listening', 'asr', EMPTY_CUA_VIEW)).toMatchObject({ status: 'listening', label: '在听指令', active: true });
    const held: PetStatusView = { status: 'listening', label: '会话进行中（主面板）', active: false, heldByMain: true };
    expect(deriveCuaPetStatus(held, 'off', undefined, EMPTY_CUA_VIEW)).toBe(held);
    const queued: PetStatusView = { status: 'connecting', label: '排队中 · 第 2 位', active: true, heldByMain: false };
    expect(deriveCuaPetStatus(queued, 'connecting', 'o5', EMPTY_CUA_VIEW)).toBe(queued);
    // o5 已连上：播放器状态无关（这个模式不出声），按进度
    const speaking: PetStatusView = { status: 'speaking', label: '说话中', active: true, heldByMain: false };
    expect(deriveCuaPetStatus(speaking, 'listening', 'o5', EMPTY_CUA_VIEW)).toMatchObject({ status: 'listening', active: true });
    const error: PetStatusView = { status: 'error', label: '异常', errorText: '打不开麦克风', active: false, heldByMain: false };
    expect(deriveCuaPetStatus(error, 'off', 'o5', EMPTY_CUA_VIEW)).toBe(error);
  });
});

// ─── asr 路线通道 ────────────────────────────────────────────

class FakeSocket implements CuaSocket {
  binaryType = 'blob';
  readyState = 0;
  bufferedAmount = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  readonly binary: number[][] = [];
  readonly text: unknown[] = [];
  closed = false;
  send(data: ArrayBufferView | string): void {
    if (typeof data === 'string') this.text.push(JSON.parse(data));
    else this.binary.push(Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength)));
  }
  close(): void {
    this.closed = true;
    this.readyState = 3;
  }
  accept(): void {
    this.readyState = 1;
    this.onopen?.({} as Event);
  }
  serverSend(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }
  serverClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

class FakeMic implements WakeMic {
  closed = false;
  constructor(readonly emit: (pcm16: Int16Array) => void) {}
  close(): void {
    this.closed = true;
  }
}

function linkRig(mic: { reject?: unknown } = {}) {
  const state = {
    socket: new FakeSocket(),
    mics: [] as FakeMic[],
    events: [] as CuaEvent[],
    phases: [] as Array<[string, string | undefined]>,
  };
  const link = new CuaAudioLink({
    onEvent: (event) => state.events.push(event),
    onPhase: (phase, reason) => state.phases.push([phase, reason]),
    createSocket: () => state.socket,
    openMic: async (onChunk) => {
      if (mic.reject !== undefined) throw mic.reject;
      const fake = new FakeMic(onChunk);
      state.mics.push(fake);
      return fake;
    },
  });
  return { link, ...state };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('CuaAudioLink', () => {
  it('连接与麦克风并行起；都好了才算在听；开了才发 PCM；下行帧回调', async () => {
    const rig = linkRig();
    rig.link.start();
    expect(rig.socket.binaryType).toBe('arraybuffer');
    expect(rig.phases).toEqual([['connecting', undefined]]);
    await flush();
    expect(rig.mics).toHaveLength(1);
    rig.mics[0]!.emit(new Int16Array([1, 2]));
    expect(rig.socket.binary).toEqual([]); // 连接还没开：丢
    rig.socket.accept();
    expect(rig.phases.at(-1)).toEqual(['listening', undefined]);
    rig.mics[0]!.emit(new Int16Array([1, -1]));
    expect(rig.socket.binary).toEqual([[1, 0, 255, 255]]);
    rig.socket.serverSend({ type: 'cua.event', kind: 'command', commandId: 'c1', text: '打开微信', ts: 2 });
    expect(rig.events).toEqual([{ type: 'cua.event', kind: 'command', commandId: 'c1', text: '打开微信', ts: 2 }]);
  });

  it('cancel / text 发文本帧；stop 同步放掉麦克风与连接（幂等）', async () => {
    const rig = linkRig();
    rig.link.start();
    rig.socket.accept();
    await flush();
    rig.link.cancel();
    expect(rig.link.text('  打开微信 ')).toBe(true);
    expect(rig.link.text('   ')).toBe(false);
    expect(rig.socket.text).toEqual([{ type: 'cua.cancel' }, { type: 'cua.text', text: '打开微信' }]);
    for (const frame of rig.socket.text) expect(protocol.cuaClientMessageSchema.safeParse(frame).success).toBe(true);
    rig.link.stop();
    rig.link.stop();
    expect(rig.mics[0]!.closed).toBe(true);
    expect(rig.socket.closed).toBe(true);
    expect(rig.phases.filter(([phase]) => phase === 'off')).toEqual([['off', undefined]]);
    expect(rig.link.text('x')).toBe(false);
  });

  it('服务端没开就关 = 带原因结束；开着时被关 = 正常结束；都放掉麦克风', async () => {
    const early = linkRig();
    early.link.start();
    await flush();
    early.socket.serverClose();
    expect(early.phases.at(-1)?.[0]).toBe('off');
    expect(early.phases.at(-1)?.[1]).toMatch(/连不上/);
    expect(early.mics[0]!.closed).toBe(true);

    const late = linkRig();
    late.link.start();
    late.socket.accept();
    await flush();
    late.socket.serverSend({ type: 'cua.event', kind: 'error', message: '本机语音模型缺失', ts: 3 });
    late.socket.serverClose();
    expect(late.events.map((event) => event.message)).toEqual(['本机语音模型缺失']);
    expect(late.phases.at(-1)).toEqual(['off', undefined]);
    expect(late.mics[0]!.closed).toBe(true);
  });

  it('麦克风权限被拒：带原因结束并关连接；开麦克风途中 stop：开好立即关掉', async () => {
    const denied = linkRig({ reject: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) });
    denied.link.start();
    denied.socket.accept();
    await flush();
    expect(denied.phases.at(-1)?.[1]).toMatch(/麦克风权限/);
    expect(denied.socket.closed).toBe(true);

    const stopped = linkRig();
    stopped.link.start();
    stopped.link.stop();
    await flush();
    expect(stopped.mics[0]!.closed).toBe(true);
  });
});

// ─── WS 地址 locale ───────────────────────────────────────────

describe('/ws/cua 地址带界面语言', () => {
  it('cuaSocketUrl：有 locale 带查询参数、https 走 wss、空 locale 不带', () => {
    expect(cuaSocketUrl({ protocol: 'http:', host: '127.0.0.1:46173' }, 'zh-CN')).toBe('ws://127.0.0.1:46173/ws/cua?locale=zh-CN');
    expect(cuaSocketUrl({ protocol: 'https:', host: 'cpm.example' }, 'en')).toBe('wss://cpm.example/ws/cua?locale=en');
    expect(cuaSocketUrl({ protocol: 'http:', host: '127.0.0.1:46173' }, '')).toBe('ws://127.0.0.1:46173/ws/cua');
  });

  it('缺省取 i18n 当前界面语言；CuaAudioLink 的缺省 socket 也走这个地址', async () => {
    const previous = useLocaleStore.getState().preference;
    const urls: string[] = [];
    class CaptureSocket implements CuaSocket {
      binaryType = '';
      readyState = 0;
      bufferedAmount = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      onerror: ((event: Event) => void) | null = null;
      constructor(url: string) {
        urls.push(url);
      }
      send(): void {}
      close(): void {
        this.readyState = 3;
      }
    }
    const originalWebSocket = globalThis.WebSocket;
    try {
      useLocaleStore.getState().setPreference('zh-CN');
      expect(currentCuaLocale()).toBe('zh-CN');
      expect(cuaSocketUrl()).toBe('ws://127.0.0.1:46173/ws/cua?locale=zh-CN');
      vi.stubGlobal('WebSocket', CaptureSocket);
      const link = new CuaAudioLink({
        onEvent: () => undefined,
        onPhase: () => undefined,
        openMic: async () => new FakeMic(() => undefined),
      });
      link.start();
      await flush();
      link.stop();
      expect(urls).toEqual(['ws://127.0.0.1:46173/ws/cua?locale=zh-CN']);
    } finally {
      vi.stubGlobal('WebSocket', originalWebSocket);
      useLocaleStore.getState().setPreference(previous);
    }
  });
});

// ─── 菜单 ────────────────────────────────────────────────────

const ARGS: PetMenuArgs = { active: false, muted: false, speaking: false, mainVisible: true, pinMode: 'always_on_top', scale: 100, role: 'haru', roles: [{ id: 'haru', name: 'Haru' }] };

function ids(items: PetMenuItem[]): string[] {
  return items.flatMap((item) => (item.kind === 'item' ? [item.id] : item.kind === 'submenu' ? ids(item.items) : []));
}

describe('右键菜单「模式」', () => {
  it('带 mode 才出子菜单（radio 勾选当前模式），位置在「角色」之前；不带与原来一致', () => {
    expect(ids(buildPetMenu(ARGS, { native: true }))).not.toContain('mode:cua');
    const items = buildPetMenu({ ...ARGS, mode: 'cua' }, { native: true });
    const sub = items.find((item) => item.kind === 'submenu' && item.label === '模式');
    expect(sub).toMatchObject({
      items: [
        { id: 'mode:duplex', type: 'radio', checked: false },
        { id: 'mode:cua', type: 'radio', checked: true },
      ],
    });
    expect(ids(items).indexOf('mode:cua')).toBeLessThan(ids(items).indexOf('role:haru'));
  });

  it('原生弹菜单参数带 mode（不带时不出这个键）', async () => {
    const calls: Array<[string, unknown]> = [];
    const shell = createPetShell({
      __TAURI_INTERNALS__: {
        invoke: async (cmd: string, args?: Record<string, unknown>) => {
          calls.push([cmd, args]);
          return undefined;
        },
      },
    });
    shell.popupMenu({ ...ARGS, mode: 'duplex' });
    shell.popupMenu(ARGS);
    await Promise.resolve();
    expect((calls[0]?.[1] as Record<string, unknown>).mode).toBe('duplex');
    expect(calls[1]?.[1]).not.toHaveProperty('mode');
  });
});

// ─── store 真链路 ────────────────────────────────────────────

class FakeWebSocket {
  static readonly OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: Record<string, unknown>[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {
    this.readyState = 3;
  }
  accept(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

describe('store：surface=cua 的会话', () => {
  beforeAll(() => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('navigator', { language: 'zh-CN' });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    useInteractionSessionStore.getState().disconnect();
  });

  it('session.start.options.surface=cua（过协议校验）；下行 cua.event 交给订阅者、不进转写；退订后不再收', async () => {
    await useInteractionSessionStore.getState().connect({ muteOnConnect: false, video: false, fc: true, surface: 'cua' });
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.accept();
    const start = socket.sent.find((item) => item.type === 'session.start')!;
    expect((start.options as Record<string, unknown>).surface).toBe('cua');
    expect(protocol.interactionClientMessageSchema.safeParse(start).success).toBe(true);

    const received: CuaEvent[] = [];
    const unsubscribe = subscribeCuaEvents((event) => received.push(event));
    const frame = { type: 'cua.event', kind: 'action', commandId: 'c1', step: 1, status: 'running', label: '打开 微信', ts: 5 };
    expect(protocol.interactionServerMessageSchema.safeParse(frame).success).toBe(true);
    socket.onmessage?.({ data: JSON.stringify(frame) });
    expect(received).toEqual([frame]);
    expect(useInteractionSessionStore.getState().transcript).toEqual([]);
    unsubscribe();
    socket.onmessage?.({ data: JSON.stringify(frame) });
    expect(received).toHaveLength(1);
  });
});
