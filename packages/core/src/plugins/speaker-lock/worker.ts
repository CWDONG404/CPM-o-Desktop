/**
 * 声纹嵌入 worker（worker_threads 内运行，宿主见 engine.ts）。
 *
 * 初始化：校验模型 SHA256（损坏的 .onnx 会让 ORT 直接 abort 整个进程，必须先验）→ 构造 sherpa-onnx
 * SpeakerEmbeddingExtractor。每条 embed job：PCM16 base64 → float32 → createStream → acceptWaveform → compute。
 *
 * 停止握手与 asr/local-worker.ts 完全相同（STOP/BUSY + 宿主侧进程退出守卫）。
 * 版本红线：sherpa-onnx 1.13.x 在 Apple M4/M5 上有 ORT SME bug，依赖锁 1.12.34。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import {
  SPEAKER_CONTROL_BUSY,
  SPEAKER_CONTROL_STOP,
  type SpeakerWorkerData,
  type SpeakerWorkerEvent,
  type SpeakerWorkerRequest,
} from './worker-protocol';

/* eslint-disable @typescript-eslint/no-explicit-any */

const SAMPLE_RATE = 16_000;
const HASH_BUFFER_BYTES = 1024 * 1024;

/** 同步算文件 SHA256（worker 线程里，不占主线程）；途中被请求停止返回 undefined。 */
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

function main(): void {
  const port = parentPort;
  if (!port) return;
  const data = workerData as SpeakerWorkerData;
  const control = data.control;
  const post = (event: SpeakerWorkerEvent): void => port.postMessage(event);

  const leaveNative = (): void => {
    Atomics.store(control, SPEAKER_CONTROL_BUSY, 0);
    Atomics.notify(control, SPEAKER_CONTROL_BUSY);
  };
  /** 进 native 段：先置 BUSY 再读 STOP（顺序不能反）；已请求停止则不进。 */
  const enterNative = (): boolean => {
    Atomics.store(control, SPEAKER_CONTROL_BUSY, 1);
    if (Atomics.load(control, SPEAKER_CONTROL_STOP) === 0) return true;
    leaveNative();
    return false;
  };
  const stopRequested = (): boolean => Atomics.load(control, SPEAKER_CONTROL_STOP) !== 0;
  const exitAtSafePoint = (): void => {
    leaveNative();
    process.exit(0);
  };
  const fatal = (error: string): void => {
    leaveNative();
    post({ type: 'fatal', error });
  };

  let extractor: any;
  // 初始化整段是 native 段（BUSY 由宿主预置 1）：每步之间看一眼 STOP
  try {
    if (data.modelSha256 !== '') {
      const actual = sha256Sync(data.modelPath, stopRequested);
      if (actual === undefined) return exitAtSafePoint();
      if (actual !== data.modelSha256) return fatal(`声纹模型文件校验不符（可能已损坏或下载不完整），请重新下载：${data.modelPath}`);
    }
    if (stopRequested()) return exitAtSafePoint();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sherpa = require('sherpa-onnx-node');
    if (stopRequested()) return exitAtSafePoint();
    const startedAt = Date.now();
    extractor = new sherpa.SpeakerEmbeddingExtractor({
      model: data.modelPath,
      numThreads: data.numThreads,
      debug: false,
      provider: 'cpu',
    });
    const loadMs = Date.now() - startedAt;
    leaveNative();
    if (stopRequested()) return exitAtSafePoint();
    post({ type: 'ready', loadMs, dim: Number(extractor.dim ?? 0) });
  } catch (error) {
    return fatal(`声纹模型加载失败：${String(error instanceof Error ? error.message : error)}`);
  }

  port.on('message', (message: SpeakerWorkerRequest) => {
    if (message.type === 'stop' || stopRequested()) return exitAtSafePoint();
    if (message.type !== 'embed') return;
    if (!enterNative()) return exitAtSafePoint();
    try {
      // PCM16 s16le → float32 [-1,1]
      const raw = Buffer.from(message.pcm16b64, 'base64');
      const n = Math.floor(raw.length / 2);
      const samples = new Float32Array(n);
      for (let i = 0; i < n; i += 1) samples[i] = raw.readInt16LE(i * 2) / 32_768;

      const startedAt = Date.now();
      const stream = extractor.createStream();
      stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
      // enableExternalBuffer=false：走拷贝，避开 N-API external buffer 跨线程的坑（同 KWS / ASR worker）
      const embedding: Float32Array = extractor.compute(stream, false);
      const computeMs = Date.now() - startedAt;
      leaveNative();
      post({ type: 'result', id: message.id, embedding: Array.from(embedding), computeMs });
    } catch (error) {
      leaveNative();
      post({
        type: 'embed-error',
        id: message.id,
        error: String(error instanceof Error ? error.message : error),
      });
    }
  });
}

main();
