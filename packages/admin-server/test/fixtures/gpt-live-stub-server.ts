/**
 * 桩 GPT-Live 服务器（e2e 夹具）：讲 OpenAI GPT-Live wire 协议（`/v1/live/sessions` + Bearer）的 WebSocket 服务端，
 * 让产品里真实的 o5-adapter（O5WsClient + GptLiveCodec）连上来跑全链路。
 *
 * 帧形状照一次真实网关实连抓到的报文（2026-10-12）整理：
 * - 握手校验 `Authorization: Bearer <token>`（给了 token 选项时；不对回 HTTP 401，与网关同口径）；
 * - 上行 session.start → session.started{session:{id, model, audio:{format, output:{voice}}, delegation, status}, client_event_id}；
 * - started 之后按 frameIntervalMs 节拍持续下发 session.output_audio.delta（每帧 100ms 24k PCM16）：不说话时是**全零静音帧**，
 *   说话时是有声方波帧——与真实网关一样是连续实时流（节拍可比实时快，产品按帧时长判静音，不看墙钟）；
 * - 上行 session.input_audio.append（无回执）累计时长；收满 delegateAfterAudioMs 后按剧本发用户字幕
 *   session.input_transcript.delta（逐词，带 start_ms / end_ms）→ session.delegation.created{offset_ms, delegation:{id}}（只有 id）
 *   → 自己先垫一句（output_transcript.delta + 有声帧）；
 * - 上行 session.commentary.append{delegation_id, content} → session.commentary.appended 回执，随后口播：AI 字幕逐段
 *   session.output_transcript.delta + speakFrames 帧有声音频，说完回到静音帧；
 * - 上行 session.thinking.append → thinking.appended；session.instructions.append 只留痕；
 * - 上行 session.close → session.closed{reason:'close_requested', usage:{seconds}, client_event_id}，随后关连接。
 * 上行帧逐条留痕（音频帧只记时长，不存 base64），供断言。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';

export interface GptLiveStubOptions {
  /** 期望的 Bearer token（不给 = 不校验）。 */
  token?: string;
  /** 下行音频节拍（毫秒 / 帧；每帧固定 100ms 音频，缺省 20 = 5 倍实时）。 */
  frameIntervalMs?: number;
  /** 上行音频累计多少毫秒后触发剧本委派（缺省 400）。 */
  delegateAfterAudioMs?: number;
  /** 剧本里的用户一句话（逐词下发 input_transcript.delta；缺省不委派）。 */
  userWords?: string[];
  /** 委派 id（缺省 item_stub_1）。 */
  delegationId?: string;
  /** 委派后的垫场口播（缺省「等我看看。」）。 */
  fillerText?: string;
  /** 收到 commentary 后口播什么（入参 = commentary 原文；缺省原样念）。 */
  speakText?: (content: string) => string;
  /** 一段口播的有声帧数（缺省 3 帧 = 300ms）。 */
  speakFrames?: number;
}

/** 一条上行帧留痕（input_audio.append 只记时长）。 */
export interface GptLiveUpFrame {
  conn: number;
  at: number;
  frame: Record<string, unknown>;
}

export interface GptLiveStubServer {
  readonly url: string;
  readonly frames: GptLiveUpFrame[];
  /** 下行发出的非音频帧（音频帧太多，只计数）。 */
  readonly sentControl: Array<Record<string, unknown>>;
  framesOfType(type: string): Array<Record<string, unknown>>;
  /** 收到的上行音频总时长（ms，按 24k PCM16 字节数换算）。 */
  inputAudioMs(): number;
  /** 下发过的有声音频帧数。 */
  voicedFramesSent(): number;
  connectionCount(): number;
  /** 被 401 拒绝的握手次数。 */
  rejectedHandshakes(): number;
  openConnectionCount(): number;
  close(): Promise<void>;
}

const FRAME_MS = 100;
const RATE = 24_000;
const FRAME_SAMPLES = (RATE * FRAME_MS) / 1000;

function pcmFrame(amplitude: number): string {
  const buf = Buffer.alloc(FRAME_SAMPLES * 2);
  if (amplitude !== 0) for (let i = 0; i < FRAME_SAMPLES; i += 1) buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, i * 2);
  return buf.toString('base64');
}
const SILENT_FRAME = pcmFrame(0);
const VOICED_FRAME = pcmFrame(6_000);

interface ConnState {
  conn: number;
  socket: WebSocket;
  started: boolean;
  /** 会话音频时钟（ms，按已下发帧数推进）。 */
  clockMs: number;
  /** 待说的有声帧数。 */
  speakQueue: number;
  inputMs: number;
  delegated: boolean;
  timer: NodeJS.Timeout | undefined;
  seq: number;
}

export async function startGptLiveStub(options: GptLiveStubOptions = {}): Promise<GptLiveStubServer> {
  const frameIntervalMs = options.frameIntervalMs ?? 20;
  const delegateAfterAudioMs = options.delegateAfterAudioMs ?? 400;
  const speakFrames = Math.max(1, options.speakFrames ?? 3);
  const frames: GptLiveUpFrame[] = [];
  const sentControl: Array<Record<string, unknown>> = [];
  const conns = new Set<ConnState>();
  let connections = 0;
  let rejected = 0;
  let voicedSent = 0;

  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    if (!(request.url ?? '').startsWith('/v1/live/sessions')) {
      socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
      return;
    }
    if (options.token !== undefined && request.headers.authorization !== `Bearer ${options.token}`) {
      rejected += 1;
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{"error":{"code":"invalid_api_key"}}');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  });

  const sendControl = (state: ConnState, frame: Record<string, unknown>): void => {
    state.seq += 1;
    const withId = { event_id: `event_stub_${state.conn}_${state.seq}`, ...frame };
    sentControl.push(withId);
    state.socket.send(JSON.stringify(withId));
  };

  /** 口播：字幕按 2 字一段下发（带会话时钟），音频排进节拍队列。 */
  const speak = (state: ConnState, text: string): void => {
    const pieces = Array.from(text).reduce<string[]>((acc, char, index) => {
      if (index % 2 === 0) acc.push(char);
      else acc[acc.length - 1] += char;
      return acc;
    }, []);
    pieces.forEach((delta, index) => {
      const start = state.clockMs + index * 200;
      sendControl(state, { type: 'session.output_transcript.delta', start_ms: start, end_ms: start + 200, delta });
    });
    state.speakQueue += speakFrames;
  };

  const tickAudio = (state: ConnState): void => {
    if (state.socket.readyState !== state.socket.OPEN) return;
    const voiced = state.speakQueue > 0;
    if (voiced) {
      state.speakQueue -= 1;
      voicedSent += 1;
    }
    state.socket.send(JSON.stringify({ type: 'session.output_audio.delta', delta: voiced ? VOICED_FRAME : SILENT_FRAME }));
    state.clockMs += FRAME_MS;
  };

  const maybeDelegate = (state: ConnState): void => {
    if (state.delegated || options.userWords === undefined || state.inputMs < delegateAfterAudioMs) return;
    state.delegated = true;
    let offset = state.clockMs;
    for (const word of options.userWords) {
      sendControl(state, { type: 'session.input_transcript.delta', start_ms: offset, end_ms: offset + 200, delta: word });
      offset += 200;
    }
    sendControl(state, {
      type: 'session.delegation.created',
      offset_ms: offset - 200,
      delegation: { id: options.delegationId ?? 'item_stub_1', type: 'delegation', target: 'client' },
    });
    speak(state, options.fillerText ?? '等我看看。');
  };

  wss.on('connection', (socket: WebSocket) => {
    connections += 1;
    const state: ConnState = { conn: connections, socket, started: false, clockMs: 0, speakQueue: 0, inputMs: 0, delegated: false, timer: undefined, seq: 0 };
    conns.add(state);
    socket.on('close', () => {
      if (state.timer !== undefined) clearInterval(state.timer);
      conns.delete(state);
    });
    socket.on('message', (data) => {
      let frame: Record<string, unknown>;
      try {
        frame = JSON.parse(String(data)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = String(frame.type ?? '');
      if (type === 'session.input_audio.append') {
        const bytes = Buffer.from(String(frame.audio ?? ''), 'base64').length;
        const ms = (bytes / 2 / RATE) * 1000;
        state.inputMs += ms;
        frames.push({ conn: state.conn, at: Date.now(), frame: { type, bytes, ms, even: bytes % 2 === 0 } });
        maybeDelegate(state);
        return;
      }
      frames.push({ conn: state.conn, at: Date.now(), frame });
      switch (type) {
        case 'session.start': {
          const session = (frame.session ?? {}) as Record<string, unknown>;
          state.started = true;
          sendControl(state, {
            type: 'session.started',
            client_event_id: frame.event_id,
            session: {
              id: `live_stub_${state.conn}`,
              model: session.model,
              instructions: session.instructions,
              audio: session.audio,
              delegation: session.delegation,
              status: 'active',
              input: [],
            },
          });
          state.timer = setInterval(() => tickAudio(state), frameIntervalMs);
          break;
        }
        case 'session.commentary.append': {
          const content = String(frame.content ?? '');
          sendControl(state, { type: 'session.commentary.appended', start_ms: state.clockMs, end_ms: state.clockMs + 200, client_event_id: frame.event_id });
          speak(state, options.speakText?.(content) ?? content);
          break;
        }
        case 'session.thinking.append':
          sendControl(state, { type: 'session.thinking.appended', start_ms: state.clockMs, end_ms: state.clockMs + 200, client_event_id: frame.event_id });
          break;
        case 'session.close':
          if (state.timer !== undefined) clearInterval(state.timer);
          sendControl(state, { type: 'session.closed', reason: 'close_requested', usage: { seconds: Math.ceil(state.clockMs / 1000) }, client_event_id: frame.event_id });
          setTimeout(() => socket.close(1000), 10);
          break;
        default:
          break;
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}/v1/live/sessions`,
    frames,
    sentControl,
    framesOfType: (type) => frames.map((entry) => entry.frame).filter((frame) => frame.type === type),
    inputAudioMs: () => frames.reduce((sum, entry) => sum + (entry.frame.type === 'session.input_audio.append' ? Number(entry.frame.ms) : 0), 0),
    voicedFramesSent: () => voicedSent,
    connectionCount: () => connections,
    rejectedHandshakes: () => rejected,
    openConnectionCount: () => conns.size,
    close: async () => {
      for (const state of conns) {
        if (state.timer !== undefined) clearInterval(state.timer);
        state.socket.terminate();
      }
      wss.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
