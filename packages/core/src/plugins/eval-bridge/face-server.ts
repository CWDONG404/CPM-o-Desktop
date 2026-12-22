/**
 * 本机监听传输：把一个服务端 face（O5 v3 / GPT-Live）架在一条已握手的 ws 连接上（评测前门 /eval/<profile>/…）。
 *
 * 宿主（admin-server）只做路由 / 鉴权 / 握手，这里负责：出帧经有界队列（控制帧优先、音频积压超限丢最旧）、入帧解析交给 face、
 * face 宣告结束后等对端先关（服务端形态 2 s）再自己关、对端断开即停回路。与隧道模式共用同一套 face 与中继核心。
 */
import type { Context } from 'cordis';
import type WebSocket from 'ws';
import type { EvalProfile } from '../interaction-bridge/eval-profiles';
import { BridgeClock } from './clock';
import { createFace, type EvalProtocol, type FaceDeps, type FaceEnd, type FaceHarnessInfo, type RelayFace } from './faces';
import { parseInboundFrame } from './frames';
import { HARNESS_NAME, resolveHarnessVersion } from './harness-info';
import { DEFAULT_MAX_AUDIO_QUEUE_MS, OutQueue } from './out-queue';
import { RelayCore } from './relay-core';

const INTERNAL_INPUT_RATE = 16_000;
/** 致命错误后关连接的 close code（真机网关 session_failed 后 1000）。 */
const FATAL_CLOSE_CODE = 1000;
/** 等对端先关的兜底：到点由我方 terminate。 */
const CLOSE_FAILSAFE_MS = 3_000;

export interface ServeEvalFaceOptions {
  ctx: Context;
  protocol: Exclude<EvalProtocol, 'eval_bridge_v1'>;
  profile: EvalProfile;
  log: (line: string) => void;
  /** 连接结束（任一方关闭）回调；宿主据此释放并发槽位。 */
  onClosed?: () => void;
  harness?: FaceHarnessInfo;
}

export interface ServedFace {
  readonly face: RelayFace;
  /** 宿主主动收尾（进程退出）：停回路、发告别帧、关连接。 */
  close(reason: string): void;
}

export function serveEvalFace(ws: WebSocket, options: ServeEvalFaceOptions): ServedFace {
  const { ctx, protocol, profile, log } = options;
  const clock = new BridgeClock();
  const queue = new OutQueue({ maxAudioMs: DEFAULT_MAX_AUDIO_QUEUE_MS });
  let closed = false;
  let peerCloseTimer: NodeJS.Timeout | undefined;
  const finishClose = (code: number, reason: string): void => {
    if (peerCloseTimer !== undefined) clearTimeout(peerCloseTimer);
    peerCloseTimer = undefined;
    if (ws.readyState === ws.OPEN) {
      queue.flush();
      ws.close(code, reason);
      const failsafe = setTimeout(() => ws.terminate(), CLOSE_FAILSAFE_MS);
      failsafe.unref?.();
    } else if (ws.readyState === ws.CONNECTING) {
      ws.terminate();
    }
  };
  const harness: FaceHarnessInfo = options.harness ?? { name: HARNESS_NAME, version: resolveHarnessVersion(), profile: profile.name, mode: profile.mode };
  const deps: FaceDeps = {
    transport: {
      sendControl: (frame) => queue.pushControl(frame),
      sendAudio: (frame, durationMs) => queue.pushAudio(frame, durationMs),
      close: (code, reason) => finishClose(code, reason),
      log,
    },
    clock,
    harness,
    createCore: () => new RelayCore({ ctx, log, inRate: INTERNAL_INPUT_RATE, profile: profile.name }),
    textChannel: ctx.o5.textChannelSupported,
    hostUsage: () => ({ dropped_audio_ms: queue.droppedAudioMs, harness_t_ms: clock.nowMs() }),
    onEnd: (end: FaceEnd) => {
      if (closed) return;
      if (end.fatal || end.waitPeerCloseMs <= 0) {
        finishClose(end.fatal ? FATAL_CLOSE_CODE : 1000, end.reason);
        return;
      }
      peerCloseTimer = setTimeout(() => {
        peerCloseTimer = undefined;
        log(`对端 ${end.waitPeerCloseMs}ms 内未关连接，由我方关闭`);
        finishClose(1000, end.reason);
      }, end.waitPeerCloseMs);
      peerCloseTimer.unref?.();
    },
  };
  const face = createFace(protocol, deps);
  queue.attach({
    get writable() {
      return ws.readyState === ws.OPEN;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    send: (data) => ws.send(data),
  });
  ws.on('message', (data) => {
    const frame = parseInboundFrame(data);
    if (frame === undefined) return;
    face.onInbound(frame as unknown as Record<string, unknown>);
  });
  const onGone = (why: string): void => {
    if (closed) return;
    closed = true;
    if (peerCloseTimer !== undefined) clearTimeout(peerCloseTimer);
    peerCloseTimer = undefined;
    face.stop(why);
    queue.attach(undefined);
    queue.clear();
    options.onClosed?.();
  };
  ws.on('close', (code) => onGone(`peer_closed code=${code}`));
  ws.on('error', (error) => {
    log(`连接出错：${error.message}`);
    onGone('socket_error');
  });
  face.open();
  return {
    face,
    close(reason) {
      if (closed) return;
      face.stop(reason);
      finishClose(1000, reason);
    },
  };
}
