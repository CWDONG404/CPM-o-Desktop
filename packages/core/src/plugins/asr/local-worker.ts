/**
 * 本机转写 worker（worker_threads 内运行，宿主见 local-engine.ts）。
 *
 * 为什么必须在 worker 里：sherpa-onnx 的构造与 decode 都是同步 CPU 密集调用，放主线程会让音频时钟
 * 晚 0.6–1.5s（M5 实测）；放 worker 后主线程延迟只剩 1–5ms 的定时器本底。
 *
 * 初始化：校验模型文件 SHA256（损坏的 .onnx 会让 ORT 直接 abort 整个进程，必须先验）→ 加载 silero VAD（可选）
 * → 构造 OfflineRecognizer。每条 job：读 WAV（纯 JS）→ VAD 判断有没有人声（没有就直接回空串：纯噪声 / 静音
 * 会让模型凭空出「嗯。」「我的没有」这类字）→ 长段按静音处切块 → 逐块 decode → 拼接回报。
 * 宿主保证同一时刻只投一条 job（单飞），所以本线程不排队。
 *
 * 消息协议见 local-protocol.ts；停止握手与 KWS worker 相同：每段 sherpa native 调用前后维护控制块 BUSY，
 * 宿主置 STOP 后本线程在下一个安全点（初始化步间 / 两条消息之间 / 两块 decode 之间）自行 process.exit(0)。
 *
 * 版本红线：sherpa-onnx 1.13.x 在 Apple M4/M5 上捆绑的 ORT 有 SME bug、识别结果全空，依赖锁 1.12.34。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { decodeWav, joinTranscripts, splitForDecode } from './local-audio';
import { ASR_CONTROL_BUSY, ASR_CONTROL_STOP, type AsrWorkerData, type AsrWorkerEvent, type AsrWorkerRequest } from './local-protocol';

/* eslint-disable @typescript-eslint/no-explicit-any */

const VAD_SAMPLE_RATE = 16_000;
const VAD_WINDOW = 512;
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
  const data = workerData as AsrWorkerData;
  const control = data.control;
  const post = (event: AsrWorkerEvent): void => port.postMessage(event);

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
  /** 安全点自行退出：此刻不在任何 native 调用里（worker 内 process.exit 只结束本线程）。 */
  const exitAtSafePoint = (): void => {
    leaveNative();
    process.exit(0);
  };
  const fatal = (error: string): void => {
    leaveNative();
    post({ type: 'fatal', error });
  };

  let recognizer: any;
  let vad: any;
  // 初始化整段是 native 段（BUSY 由宿主预置 1）：每步之间看一眼 STOP
  try {
    for (const file of data.verify) {
      const actual = sha256Sync(file.path, stopRequested);
      if (actual === undefined) return exitAtSafePoint();
      if (actual !== file.sha256) return fatal(`模型文件校验不符（可能已损坏），请在设置页重新下载：${file.path}`);
    }
    if (stopRequested()) return exitAtSafePoint();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const sherpa = require('sherpa-onnx-node');
    if (stopRequested()) return exitAtSafePoint();
    const startedAt = Date.now();
    if (data.vadModel !== undefined) {
      vad = new sherpa.Vad(
        { sileroVad: { model: data.vadModel, threshold: 0.4, minSpeechDuration: 0.25, minSilenceDuration: 0.5, windowSize: VAD_WINDOW }, sampleRate: VAD_SAMPLE_RATE },
        /* bufferSizeInSeconds */ 30,
      );
      if (stopRequested()) return exitAtSafePoint();
    }
    recognizer = new sherpa.OfflineRecognizer(data.recognizerConfig);
    const loadMs = Date.now() - startedAt;
    leaveNative();
    if (stopRequested()) return exitAtSafePoint();
    post({ type: 'ready', loadMs });
  } catch (error) {
    return fatal(`本机识别模型加载失败：${String(error instanceof Error ? error.message : error)}`);
  }

  /** 这段里有没有人声（silero VAD，检出即停；调用方已在 native 段内）。 */
  const hasSpeech = (samples: Float32Array): boolean => {
    vad.reset();
    let found = false;
    for (let offset = 0; offset + VAD_WINDOW <= samples.length && !found; offset += VAD_WINDOW) {
      vad.acceptWaveform(samples.slice(offset, offset + VAD_WINDOW));
      found = vad.isDetected() || !vad.isEmpty();
    }
    if (!found) {
      vad.flush();
      found = !vad.isEmpty();
    }
    while (!vad.isEmpty()) {
      vad.front(false); // 传 false 走拷贝（Electron / N-API external buffer 限制的教训，同 KWS）
      vad.pop();
    }
    vad.reset();
    return found;
  };

  port.on('message', (message: AsrWorkerRequest) => {
    if (message.type === 'stop' || stopRequested()) return exitAtSafePoint();
    if (message.type !== 'job') return;
    let audio: ReturnType<typeof decodeWav>;
    try {
      audio = decodeWav(readFileSync(message.wavPath));
    } catch (error) {
      post({ type: 'job-error', id: message.id, error: `读取音频失败：${String(error instanceof Error ? error.message : error)}` });
      return;
    }
    const audioMs = Math.round((audio.samples.length / audio.sampleRate) * 1_000);
    const startedAt = Date.now();
    if (vad !== undefined && audio.sampleRate === VAD_SAMPLE_RATE) {
      if (!enterNative()) return exitAtSafePoint();
      let speech: boolean;
      try {
        speech = hasSpeech(audio.samples);
      } catch {
        speech = true; // 门控失败不拦识别
      }
      leaveNative();
      if (!speech) {
        post({ type: 'result', id: message.id, text: '', audioMs, decodeMs: Date.now() - startedAt, noSpeech: true });
        return;
      }
    }
    const parts: string[] = [];
    let lang: string | undefined;
    let emotion: string | undefined;
    let event: string | undefined;
    for (const chunk of splitForDecode(audio.samples, audio.sampleRate, data.maxChunkSeconds)) {
      // 每块一段 native：块与块之间是安全点（停止请求最多等一块解完）
      if (!enterNative()) return exitAtSafePoint();
      try {
        const stream = recognizer.createStream();
        stream.acceptWaveform({ samples: chunk, sampleRate: audio.sampleRate });
        recognizer.decode(stream);
        const result = recognizer.getResult(stream) as { text?: unknown; lang?: unknown; emotion?: unknown; event?: unknown };
        parts.push(typeof result.text === 'string' ? result.text : '');
        if (typeof result.lang === 'string' && result.lang !== '') lang = result.lang;
        if (typeof result.emotion === 'string' && result.emotion !== '') emotion = result.emotion;
        if (typeof result.event === 'string' && result.event !== '') event = result.event;
      } catch (error) {
        leaveNative();
        post({ type: 'job-error', id: message.id, error: `识别失败：${String(error instanceof Error ? error.message : error)}` });
        return;
      }
      leaveNative();
    }
    if (stopRequested()) return exitAtSafePoint();
    post({
      type: 'result',
      id: message.id,
      text: joinTranscripts(parts),
      audioMs,
      decodeMs: Date.now() - startedAt,
      ...(lang !== undefined ? { lang } : {}),
      ...(emotion !== undefined ? { emotion } : {}),
      ...(event !== undefined ? { event } : {}),
    });
  });
}

main();
