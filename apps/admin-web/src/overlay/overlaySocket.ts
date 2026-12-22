/**
 * 覆盖层与 admin-server 的 WS 通道（/ws/cua-overlay）：
 * - URL：(https ? wss : ws)://<host>/ws/cua-overlay；
 * - 下行帧按 @cpmo/protocol 的 cuaOverlayEventSchema 宽松校验（镜像实现，原因同 pet/cua.ts：
 *   前端只做类型依赖，协议是 CommonJS 包，生产构建里不引运行时值；test/overlay-state.test.ts 对照协议防漂移）；
 * - 上行只有 ready 问候：open 后立刻发 `{"type":"cua.overlay.ready"}`；
 * - 断开自动重连：退避 0.5s → 1s → 2s → 4s → 5s 封顶（open 成功后重置）。
 */
import type { CuaOverlayEvent } from '@cpmo/protocol';

/** 覆盖层通道路径（= @cpmo/protocol CUA_OVERLAY_WS_PATH）。 */
export const CUA_OVERLAY_WS_PATH = '/ws/cua-overlay';
/** 下行帧型（= cuaOverlayEventSchema 的 type）。 */
export const CUA_MSG_OVERLAY = 'cua.overlay';
export const OVERLAY_READY_MESSAGE = JSON.stringify({ type: 'cua.overlay.ready' });
export const OVERLAY_RECONNECT_MIN_MS = 500;
export const OVERLAY_RECONNECT_MAX_MS = 5000;

export function buildOverlayWsUrl(location: { protocol: string; host: string }): string {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${CUA_OVERLAY_WS_PATH}`;
}

const CURSOR_MODES: ReadonlySet<string> = new Set(['move', 'click', 'double', 'right', 'drag', 'scroll', 'type', 'wait', 'ok', 'fail']);
const OVERLAY_STATES: ReadonlySet<string> = new Set(['idle', 'listening', 'thinking', 'working', 'waiting', 'done', 'error']);
const RING_TONES: ReadonlySet<string> = new Set(['target', 'point', 'region']);
const HINT_TONES: ReadonlySet<string> = new Set(['info', 'ok', 'warn']);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isText(value: unknown, min: number, max: number): value is string {
  return typeof value === 'string' && value.length >= min && value.length <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 解析一帧下行 JSON（宽松，字段逐项校验；区分的联合帧型 = @cpmo/protocol cuaOverlayEventSchema）。 */
export function parseOverlayFrame(raw: unknown): CuaOverlayEvent | undefined {
  if (typeof raw !== 'string') return undefined;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(data)) return undefined;
  if (data.type !== CUA_MSG_OVERLAY) return undefined;
  if (!isFiniteNumber(data.ts)) return undefined;
  const ts = data.ts;
  const kind = data.kind;
  switch (kind) {
    case 'presence': {
      if (typeof data.on !== 'boolean') return undefined;
      const out: Extract<CuaOverlayEvent, { kind: 'presence' }> = { type: 'cua.overlay', kind: 'presence', on: data.on, ts };
      if (data.state !== undefined) {
        if (typeof data.state !== 'string' || !OVERLAY_STATES.has(data.state)) return undefined;
        out.state = data.state as NonNullable<typeof out.state>;
      }
      if (data.label !== undefined) {
        if (!isText(data.label, 0, 120)) return undefined;
        out.label = data.label;
      }
      return out;
    }
    case 'cursor': {
      if (typeof data.mode !== 'string' || !CURSOR_MODES.has(data.mode)) return undefined;
      if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y)) return undefined;
      const out: Extract<CuaOverlayEvent, { kind: 'cursor' }> = {
        type: 'cua.overlay',
        kind: 'cursor',
        mode: data.mode as Extract<CuaOverlayEvent, { kind: 'cursor' }>['mode'],
        x: data.x,
        y: data.y,
        ts,
      };
      for (const key of ['x2', 'y2', 'dx', 'dy'] as const) {
        const value = data[key];
        if (value === undefined) continue;
        if (!isFiniteNumber(value)) return undefined;
        out[key] = value;
      }
      if (data.label !== undefined) {
        if (!isText(data.label, 0, 120)) return undefined;
        out.label = data.label;
      }
      return out;
    }
    case 'ring': {
      if (!isText(data.id, 1, 64)) return undefined;
      if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y) || !isFiniteNumber(data.w) || !isFiniteNumber(data.h)) return undefined;
      const out: Extract<CuaOverlayEvent, { kind: 'ring' }> = {
        type: 'cua.overlay',
        kind: 'ring',
        id: data.id,
        x: data.x,
        y: data.y,
        w: data.w,
        h: data.h,
        ts,
      };
      if (data.label !== undefined) {
        if (!isText(data.label, 0, 120)) return undefined;
        out.label = data.label;
      }
      if (data.step !== undefined) {
        if (typeof data.step !== 'number' || !Number.isInteger(data.step) || data.step < 1 || data.step > 99) return undefined;
        out.step = data.step;
      }
      if (data.tone !== undefined) {
        if (typeof data.tone !== 'string' || !RING_TONES.has(data.tone)) return undefined;
        out.tone = data.tone as NonNullable<typeof out.tone>;
      }
      if (data.ttlMs !== undefined) {
        if (!isFiniteNumber(data.ttlMs) || data.ttlMs < 0) return undefined;
        out.ttlMs = data.ttlMs;
      }
      return out;
    }
    case 'hint': {
      if (!isText(data.id, 1, 64)) return undefined;
      if (!isFiniteNumber(data.x) || !isFiniteNumber(data.y)) return undefined;
      if (!isText(data.text, 1, 240)) return undefined;
      const out: Extract<CuaOverlayEvent, { kind: 'hint' }> = {
        type: 'cua.overlay',
        kind: 'hint',
        id: data.id,
        x: data.x,
        y: data.y,
        text: data.text,
        ts,
      };
      if (data.tone !== undefined) {
        if (typeof data.tone !== 'string' || !HINT_TONES.has(data.tone)) return undefined;
        out.tone = data.tone as NonNullable<typeof out.tone>;
      }
      if (data.ttlMs !== undefined) {
        if (!isFiniteNumber(data.ttlMs) || data.ttlMs < 0) return undefined;
        out.ttlMs = data.ttlMs;
      }
      return out;
    }
    case 'ink': {
      if (!isText(data.verb, 1, 32)) return undefined;
      if (!isRecord(data.args)) return undefined;
      if (typeof data.raw !== 'string' || data.raw.length > 2000) return undefined;
      const out: Extract<CuaOverlayEvent, { kind: 'ink' }> = {
        type: 'cua.overlay',
        kind: 'ink',
        verb: data.verb,
        args: data.args,
        raw: data.raw,
        ts,
      };
      if (data.id !== undefined) {
        if (!isText(data.id, 1, 64)) return undefined;
        out.id = data.id;
      }
      return out;
    }
    case 'erase': {
      const out: Extract<CuaOverlayEvent, { kind: 'erase' }> = { type: 'cua.overlay', kind: 'erase', ts };
      if (data.id !== undefined) {
        if (!isText(data.id, 1, 64)) return undefined;
        out.id = data.id;
      }
      return out;
    }
    case 'clear':
      return { type: 'cua.overlay', kind: 'clear', ts };
    default:
      return undefined;
  }
}

/** 第 attempt 次重连的等待毫秒（0 起）：min(5000, 500 * 2^attempt)。 */
export function nextReconnectDelay(attempt: number): number {
  const safe = Math.max(0, Math.floor(attempt));
  return Math.min(OVERLAY_RECONNECT_MAX_MS, OVERLAY_RECONNECT_MIN_MS * 2 ** safe);
}

export interface OverlaySocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface OverlayLinkOptions {
  createSocket: () => OverlaySocketLike;
  onEvent: (event: CuaOverlayEvent) => void;
  onOpen?: () => void;
  onClose?: () => void;
  /** 测试注入用；缺省 setTimeout / clearTimeout。 */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

export class OverlayLink {
  private readonly options: OverlayLinkOptions;
  private socket: OverlaySocketLike | null = null;
  private timer: unknown = null;
  private attempt = 0;
  private stopped = false;

  constructor(options: OverlayLinkOptions) {
    this.options = options;
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === 1;
  }

  start(): void {
    if (this.stopped || this.socket !== null || this.timer !== null) return;
    this.open();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      socket.close();
    }
  }

  private open(): void {
    let socket: OverlaySocketLike;
    try {
      socket = this.options.createSocket();
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket !== socket) return;
      this.attempt = 0;
      socket.send(OVERLAY_READY_MESSAGE);
      this.options.onOpen?.();
    };
    socket.onmessage = (event: { data: unknown }) => {
      if (this.socket !== socket) return;
      const parsed = parseOverlayFrame(event.data);
      if (parsed !== undefined) this.options.onEvent(parsed);
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      this.options.onClose?.();
      this.scheduleReconnect();
    };
    socket.onerror = () => {
      // 随后必有 close：在 onclose 里统一处理
    };
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.timer !== null) return;
    const delay = nextReconnectDelay(this.attempt);
    this.attempt += 1;
    const setTimer = this.options.setTimeoutFn ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
    this.timer = setTimer(() => {
      this.timer = null;
      if (this.stopped || this.socket !== null) return;
      this.open();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    const handle = this.timer;
    this.timer = null;
    if (this.options.clearTimeoutFn !== undefined) this.options.clearTimeoutFn(handle);
    else clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
}
