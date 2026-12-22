/**
 * 流式转写 worker（worker_threads 内运行，宿主见 streaming-engine.ts）：两遍式的第一遍，说话期间出临时字。
 *
 * 为什么必须在 worker 里：OnlineRecognizer 只有同步 API，按实时节奏在主线程喂，每 0.64s 一次约 8–27ms 的解码尖峰
 * （调研 REPORT §8/§9 与 2026-10-04 实测 128ms 块单块约 8ms），会拖慢 O5 的音频时钟；放进 worker 主线程只剩一次 postMessage。
 *
 * 初始化：校验模型文件 SHA256 → 构造 OnlineRecognizer（1 线程、不开端点检测：分段由录音插件的能量 VAD 决定）。
 * 每段（id = 录音段 id）：begin 建流 → audio 逐块 acceptWaveform + 能解就解 → 文字变了且距上次下发 ≥ throttleMs 才回报 partial
 * （没到间隔就挂一个补发定时器，保证最后一次变化也会送达）→ end 补 tailPaddingSeconds 静音 + inputFinished、解完回报 done。
 * 多段可并存（多个会话同时在说），各自独立。
 *
 * 停止握手与离线 worker 相同（local-protocol.ts）：每段 native 调用前后维护 BUSY，宿主置 STOP 后在下一个安全点
 * （两条消息之间 / 两块之间）自行 process.exit(0)。版本红线同样是 sherpa-onnx 1.12.34。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { ASR_CONTROL_BUSY, ASR_CONTROL_STOP } from './local-protocol';
import type { AsrStreamEvent, AsrStreamRequest, AsrStreamWorkerData } from './streaming-protocol';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SAMPLE_RATE = 16_000;
const HASH_BUFFER_BYTES = 1024 * 1024;

interface LiveStream {
  stream: any;
  text: string;
  sentText: string;
  lastSentAt: number;
  samples: number;
  timer?: NodeJS.Timeout;
}

/** 同步算文件 SHA256（worker 线程里）；途中被请求停止返回 undefined。 */
function sha256Sync(file: string, stopRequested: () => boolean): string | undefined {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(HASH_BUFFER_BYTES);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      if (stopRequested()) return undefined;
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * 临时字清理：流式 CTC 模型的词表（byte-BPE）拼不出的英文词出 `<unk>`（「写一个<unk> 介绍的<unk>」，真链路实测），
 * 直接显示很难看——去掉 `<unk>`、压掉多余空白。定稿由离线模型出，英文词在定稿里会补回来。
 */
export function cleanStreamingText(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/<unk>/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** PCM16 s16le → [-1, 1) Float32。 */
export function pcm16ToFloat32(pcm: ArrayBuffer): Float32Array {
  const view = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
  const out = new Float32Array(view.length);
  for (let index = 0; index < view.length; index += 1) out[index] = (view[index] ?? 0) / 32768;
  return out;
}

function main(): void {
  const port = parentPort;
  if (!port) return;
  const data = workerData as AsrStreamWorkerData;
  const control = data.control;
  const post = (event: AsrStreamEvent): void => port.postMessage(event);
  const leaveNative = (): void => {
    Atomics.store(control, ASR_CONTROL_BUSY, 0);
    Atomics.notify(control, ASR_CONTROL_BUSY);
  };
  /** 进 native 段：先置 BUSY 再读 STOP（顺序不能反）；已请求停止则不进。 */
  const enterNative = (): boolean => {
    Atomics.store(control, ASR_CONTROL_BUSY, 1);
    if (Atomics.load(control, ASR_CONTROL_STOP) === 0) return true;
    leaveNative();
    return false;
  };
  const stopRequested = (): boolean => Atomics.load(control, ASR_CONTROL_STOP) !== 0;
  const exitAtSafePoint = (): void => {
    leaveNative();
    process.exit(0);
  };

  let recognizer: any;
  // 初始化整段是 native 段（BUSY 由宿主预置 1）
  try {
    for (const file of data.verify) {
      const actual = sha256Sync(file.path, stopRequested);
      if (actual === undefined) return exitAtSafePoint();
      if (actual !== file.sha256) {
        leaveNative();
        post({ type: 'fatal', error: `流式模型文件校验不符（可能已损坏），请在设置页重新下载：${file.path}` });
        return;
      }
    }
    if (stopRequested()) return exitAtSafePoint();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sherpa = require('sherpa-onnx-node');
    if (stopRequested()) return exitAtSafePoint();
    const startedAt = Date.now();
    recognizer = new sherpa.OnlineRecognizer(data.recognizerConfig);
    leaveNative();
    if (stopRequested()) return exitAtSafePoint();
    post({ type: 'ready', loadMs: Date.now() - startedAt });
  } catch (error) {
    leaveNative();
    post({ type: 'fatal', error: `流式识别模型加载失败：${String(error instanceof Error ? error.message : error)}` });
    return;
  }

  const streams = new Map<string, LiveStream>();

  const send = (id: string, live: LiveStream): void => {
    if (live.timer !== undefined) clearTimeout(live.timer);
    live.timer = undefined;
    if (live.text === live.sentText || streams.get(id) !== live) return;
    live.sentText = live.text;
    live.lastSentAt = Date.now();
    post({ type: 'partial', id, text: live.text });
  };

  /** 文字变了：够间隔就立刻发，否则挂一个补发定时器（同一段只挂一个）。 */
  const schedule = (id: string, live: LiveStream): void => {
    if (live.text === live.sentText) return;
    const wait = live.lastSentAt + data.throttleMs - Date.now();
    if (wait <= 0) return send(id, live);
    if (live.timer === undefined) live.timer = setTimeout(() => send(id, live), wait);
  };

  const begin = (id: string): LiveStream | undefined => {
    const existing = streams.get(id);
    if (existing !== undefined) return existing;
    if (!enterNative()) return undefined;
    try {
      const live: LiveStream = { stream: recognizer.createStream(), text: '', sentText: '', lastSentAt: 0, samples: 0 };
      streams.set(id, live);
      return live;
    } catch (error) {
      post({ type: 'stream-error', id, error: `建流失败：${String(error instanceof Error ? error.message : error)}` });
      return undefined;
    } finally {
      leaveNative();
    }
  };

  /** 喂一块并把能解的都解掉；返回 false = 已请求停止（调用方退出）。 */
  const feed = (id: string, live: LiveStream, samples: Float32Array): boolean => {
    if (!enterNative()) return false;
    try {
      live.stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
      while (recognizer.isReady(live.stream)) recognizer.decode(live.stream);
      const result = recognizer.getResult(live.stream) as { text?: unknown };
      live.text = cleanStreamingText(result.text);
      live.samples += samples.length;
    } catch (error) {
      streams.delete(id);
      if (live.timer !== undefined) clearTimeout(live.timer);
      post({ type: 'stream-error', id, error: `流式识别失败：${String(error instanceof Error ? error.message : error)}` });
    } finally {
      leaveNative();
    }
    return true;
  };

  port.on('message', (message: AsrStreamRequest) => {
    if (message.type === 'stop' || stopRequested()) return exitAtSafePoint();
    if (message.type === 'begin') {
      if (begin(message.id) === undefined && stopRequested()) exitAtSafePoint();
      return;
    }
    if (message.type === 'cancel') {
      const live = streams.get(message.id);
      if (live?.timer !== undefined) clearTimeout(live.timer);
      streams.delete(message.id);
      return;
    }
    if (message.type === 'audio') {
      const live = begin(message.id);
      if (live === undefined) return stopRequested() ? exitAtSafePoint() : undefined;
      if (!feed(message.id, live, pcm16ToFloat32(message.pcm))) return exitAtSafePoint();
      if (streams.get(message.id) === live) schedule(message.id, live);
      return;
    }
    // end：补一小段静音让模型吐出最后几帧，解完回报 done（这一段的流结束）
    const live = streams.get(message.id);
    if (live === undefined) {
      post({ type: 'done', id: message.id, text: '', audioMs: 0 });
      return;
    }
    if (!feed(message.id, live, new Float32Array(Math.round(data.tailPaddingSeconds * SAMPLE_RATE)))) return exitAtSafePoint();
    if (streams.get(message.id) !== live) return; // feed 里失败已回报 stream-error
    if (!enterNative()) return exitAtSafePoint();
    try {
      live.stream.inputFinished();
      while (recognizer.isReady(live.stream)) recognizer.decode(live.stream);
      const result = recognizer.getResult(live.stream) as { text?: unknown };
      live.text = typeof result.text === 'string' ? cleanStreamingText(result.text) : live.text;
    } catch {
      // 收尾失败：沿用最后一次的文字
    } finally {
      leaveNative();
    }
    if (live.timer !== undefined) clearTimeout(live.timer);
    streams.delete(message.id);
    post({ type: 'done', id: message.id, text: live.text, audioMs: Math.round((live.samples / SAMPLE_RATE) * 1_000) });
  });
}

main();
