/**
 * 桩 cpmrt serve（kernel-serve 夹具）：讲 ACP over WebSocket 线协议的 WS 服务端——
 * 一条 WS text message = 一条 JSON-RPC（对齐 mint/crates/mint-core/src/serve/transport.rs），
 * 让 kernel duplex 回路（src/kernel-duplex.ts）连上来跑全链路。
 *
 * - 请求（initialize / session/new / _mint/duplex/start / text_in / barge_in / playback / end）按剧本回执：
 *   initialize → {protocolVersion:1, agentCapabilities:{}}；session/new → {sessionId:'ks-1'}；
 *   _mint/duplex/start → {generation:1, codec:'o5-realtime', caps:{ack:true, forceListen:true, standalone:true, video:false, rotation:false}}
 *   （startOptions.startError 给了则回 JSON-RPC error——-32012 单通道红线用例；startOptions.startCaps 可覆盖 caps）；
 *   text_in → {turn:1}；barge_in / playback → null；end → {phase:'closed', turns:1}；
 * - 通知（_mint/duplex/audio_in / _mint/duplex/video_in）留痕不回执；
 * - 下行推送（push* 方法）：`_mint/duplex/audio_out` 与 `session/update`
 *   （agent_message_chunk / user_message_chunk / agent_thought_chunk / session_info_update，`_meta["mint/duplex"]` 相位帧）；
 * - 上行帧（frames）与下行帧（sent）逐条留痕，供断言。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';

export interface KernelServeStub {
  port: number;
  close(): Promise<void>;
  /** 收到的上行 JSON-RPC 帧原文（requests + notifications）。 */
  readonly frames: string[];
  /** 已回执的请求 method 列表（按到达顺序）。 */
  readonly handled: string[];
  /** 连接上的音频入向通知（pcm16 / seq）。 */
  readonly audioIn: Array<{ pcm16: string; seq: number }>;
  /** 连接上的视频入向通知（`_mint/duplex/video_in` 的 jpeg，按到达顺序）。 */
  readonly videoIn: string[];
  /** 推一条 `_mint/duplex/audio_out`。 */
  pushAudioOut(pcm: string, turn: number, rate?: number): void;
  /** 推一条 `session/update`（agent_message_chunk，`_meta["mint/duplex"]` 带 provider 口播）。 */
  pushTranscript(text: string, turn: number): void;
  /** 推一条 `session/update`（user_message_chunk，`_meta["mint/duplex"]` 带 origin=user_transcript——W7 用户转写）。 */
  pushUserTranscript(text: string, turn: number): void;
  /** 推一条 `session/update`（agent_thought_chunk）。 */
  pushThought(text: string): void;
  /** 推一条 `session_info_update._meta["mint/duplex"]` 相位帧。 */
  pushPhase(info: Record<string, unknown>): void;
}

/** startKernelServeStub 的剧本项。 */
export interface KernelServeStubOptions {
  /** `_mint/duplex/start` 回 JSON-RPC error（-32012 单通道红线等；形状照 mint rpc_error_for：code/message/data）。 */
  startError?: { code: number; message: string; data?: Record<string, unknown> };
  /** `_mint/duplex/start` 回执的 caps 覆盖（缺省 {ack:true, forceListen:true, standalone:true, video:false, rotation:false}）。 */
  startCaps?: Record<string, unknown>;
}

export async function startKernelServeStub(options?: KernelServeStubOptions): Promise<KernelServeStub> {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  const frames: string[] = [];
  const handled: string[] = [];
  const audioIn: Array<{ pcm16: string; seq: number }> = [];
  const videoIn: string[] = [];
  const sockets = new Set<WebSocket>();
  let nextId = 1;
  let sessionCount = 0;

  const send = (frame: unknown): void => {
    for (const socket of sockets) {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
    }
  };
  const respond = (id: number | string, result: unknown): void => {
    send({ jsonrpc: '2.0', id, result });
  };

  server.on('upgrade', (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    wss.handleUpgrade(request, socket, head, (client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      client.on('message', (raw) => {
        const text = String(raw);
        frames.push(text);
        let frame: { id?: number | string; method?: string; params?: Record<string, unknown> };
        try {
          frame = JSON.parse(text) as typeof frame;
        } catch {
          return;
        }
        if (frame.method === undefined) return;
        switch (frame.method) {
          case 'initialize':
            handled.push(frame.method);
            respond(frame.id ?? 0, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
            return;
          case 'session/new':
            handled.push(frame.method);
            sessionCount += 1;
            respond(frame.id ?? 0, { sessionId: `ks-${sessionCount}` });
            return;
          case '_mint/duplex/start':
            handled.push(frame.method);
            if (options?.startError !== undefined) {
              send({
                jsonrpc: '2.0',
                id: frame.id ?? 0,
                error: { code: options.startError.code, message: options.startError.message, ...(options.startError.data !== undefined ? { data: options.startError.data } : {}) },
              });
              return;
            }
            respond(frame.id ?? 0, {
              generation: 1,
              codec: 'o5-realtime',
              caps: options?.startCaps ?? { ack: true, forceListen: true, standalone: true, video: false, rotation: false },
            });
            return;
          case '_mint/duplex/text_in':
            handled.push(frame.method);
            respond(frame.id ?? 0, { turn: 1 });
            return;
          case '_mint/duplex/barge_in':
          case '_mint/duplex/playback':
            handled.push(frame.method);
            respond(frame.id ?? 0, null);
            return;
          case '_mint/duplex/end':
            handled.push(frame.method);
            respond(frame.id ?? 0, { phase: 'closed', turns: 1 });
            return;
          case '_mint/duplex/audio_in':
            audioIn.push({ pcm16: String(frame.params?.pcm16 ?? ''), seq: Number(frame.params?.seq ?? 0) });
            return;
          case '_mint/duplex/video_in':
            videoIn.push(String(frame.params?.jpeg ?? ''));
            return;
          default:
            if (frame.id !== undefined) {
              respond(frame.id, null);
            }
            return;
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    frames,
    handled,
    audioIn,
    videoIn,
    pushAudioOut(pcm: string, turn: number, rate = 24_000): void {
      send({ jsonrpc: '2.0', method: '_mint/duplex/audio_out', params: { sessionId: 'ks-1', turn, pcm, rate } });
    },
    pushTranscript(text: string, turn: number): void {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'ks-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          _meta: { 'mint/duplex': { turn, origin: 'provider', final: true } },
        },
      });
    },
    pushUserTranscript(text: string, turn: number): void {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'ks-1',
          update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
          _meta: { 'mint/duplex': { turn, origin: 'user_transcript', final: true } },
        },
      });
    },
    pushThought(text: string): void {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'ks-1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } } },
      });
    },
    pushPhase(info: Record<string, unknown>): void {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'ks-1',
          update: { sessionUpdate: 'session_info_update', meta: { 'mint/session': {} } },
          _meta: { 'mint/duplex': info },
        },
      });
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        for (const socket of sockets) socket.terminate();
        wss.close();
        server.close(() => resolve());
      });
    },
  };
}
