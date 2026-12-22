/**
 * KWS worker（worker_threads 内运行，主线程入口见 kws-engine.ts）。
 *
 * 隔离目的：sherpa-onnx 解码是 CPU 密集同步调用，放 worker 保证不占
 * Node 主线程（音频时钟红线 §14.1）；JS 层异常也被隔离——worker 崩溃
 * 由宿主捕获重启/降级，绝不崩主进程。
 *
 * 链路：PCM float32 → silero-VAD 门控（静音期 KWS 不吃料，常驻 CPU 更低；
 * 语音起始补喂 0.6s 预滚环避免掐头漏检）→ KeywordSpotter 流式解码 → 命中回报。
 *
 * 消息协议：
 * - 入：{type:'pcm', buffer:ArrayBuffer}（16k mono float32，transfer 语义）| {type:'stop'}
 * - 出：{type:'ready'} | {type:'hit', keyword} | {type:'fatal', error}
 *
 * 停止：宿主从不在本线程可能处于 native 调用时 terminate（会 SIGABRT，见 kws-protocol.ts）。
 * 每段 sherpa native 调用前后维护控制块 BUSY，宿主置 STOP 后本线程在下一个安全点
 * （初始化步间 / 两条消息之间）自行 process.exit(0)；native 对象随 env 回收由 finalizer 释放。
 *
 * 实战教训（更早那版踩过的 P0）：sherpa-onnx 1.13.x 在 Apple M4/M5 捆绑 ORT
 * 有 SME bug 输出全空，依赖锁 1.12.34；silero_vad 必须 v4（1.12 不支持 v5）。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { KWS_CONTROL_BUSY, KWS_CONTROL_STOP } from './kws-protocol';

interface KwsWorkerData {
  vadModel: string;
  encoder: string;
  decoder: string;
  joiner: string;
  tokens: string;
  /** keywords 文件内容（行格式见 pinyin.ts；worker 落临时文件供 native 读取）。 */
  keywordsFileContent: string;
  keywordsScore: number;
  keywordsThreshold: number;
  /** 停止握手控制块（SharedArrayBuffer，槽位见 kws-protocol.ts；宿主已预置 BUSY=1）。 */
  control: Int32Array;
}

const SAMPLE_RATE = 16_000;
const VAD_WINDOW = 512;
/** 语音判定后的续喂时长（样本数）：VAD 抖动间隙不打断 KWS 解码流。 */
const SPEECH_HANGOVER_SAMPLES = SAMPLE_RATE;
/** 预滚环容量（样本数，约 0.6s）：语音起始前的尾音补喂，避免掐头。 */
const PRE_ROLL_CAPACITY = 9_600;

/* eslint-disable @typescript-eslint/no-explicit-any */

function main(): void {
  const port = parentPort;
  if (!port) return;
  const data = workerData as KwsWorkerData;
  const control = data.control;

  const leaveNative = (): void => {
    Atomics.store(control, KWS_CONTROL_BUSY, 0);
    Atomics.notify(control, KWS_CONTROL_BUSY);
  };
  /** 进 native 段：先置 BUSY 再读 STOP（顺序不能反，见 kws-protocol.ts）；已请求停止则不进。 */
  const enterNative = (): boolean => {
    Atomics.store(control, KWS_CONTROL_BUSY, 1);
    if (Atomics.load(control, KWS_CONTROL_STOP) === 0) return true;
    leaveNative();
    return false;
  };
  const stopRequested = (): boolean => Atomics.load(control, KWS_CONTROL_STOP) !== 0;
  /** 安全点自行退出：此刻不在任何 native 调用里（process.exit 在 worker 内只结束本线程）。 */
  const exitAtSafePoint = (): void => {
    leaveNative();
    process.exit(0);
  };

  let sherpa: any;
  let vad: any;
  let kws: any;
  let kwsStream: any;
  // 初始化整段是 native 段（BUSY 由宿主预置 1）：每步之间看一眼 STOP，已请求停止就不再进下一步
  try {
    if (stopRequested()) return exitAtSafePoint();
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sherpa = require('sherpa-onnx-node');
    if (stopRequested()) return exitAtSafePoint();
    vad = new sherpa.Vad(
      {
        sileroVad: {
          model: data.vadModel,
          // 感知通道是独立裸采集流（无 NS/AGC），远场电平可能偏低，阈值放宽
          threshold: 0.35,
          minSpeechDuration: 0.25,
          minSilenceDuration: 0.5,
          windowSize: VAD_WINDOW,
        },
        sampleRate: SAMPLE_RATE,
      },
      /* bufferSizeInSeconds */ 30,
    );
    if (stopRequested()) return exitAtSafePoint();
    const keywordsDir = mkdtempSync(path.join(tmpdir(), 'cpm-kws-'));
    const keywordsFile = path.join(keywordsDir, 'keywords.txt');
    try {
      writeFileSync(keywordsFile, data.keywordsFileContent, 'utf-8');
      // 最长的一步（约 1s）：宿主在此期间请求停止也只能等它返回
      kws = new sherpa.KeywordSpotter({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: data.encoder, decoder: data.decoder, joiner: data.joiner },
          tokens: data.tokens,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        },
        maxActivePaths: 4,
        keywordsFile,
        keywordsScore: data.keywordsScore,
        keywordsThreshold: data.keywordsThreshold,
      });
    } finally {
      // keywords 文件只在构造期读取：用完即删（热重载/快速重启不再每次遗留临时目录）
      try {
        rmSync(keywordsDir, { recursive: true, force: true });
      } catch {
        // 清理失败不影响识别
      }
    }
    if (stopRequested()) return exitAtSafePoint();
    kwsStream = kws.createStream();
  } catch (error) {
    leaveNative();
    port.postMessage({ type: 'fatal', error: `KWS 初始化失败：${String(error)}` });
    return;
  }

  // ── VAD 门控状态 ──
  let vadBuffer = new Float32Array(0);
  let hangover = 0;
  const preRoll: Float32Array[] = [];
  let preRollSize = 0;

  const pushPreRoll = (samples: Float32Array): void => {
    preRoll.push(samples);
    preRollSize += samples.length;
    while (preRollSize > PRE_ROLL_CAPACITY && preRoll.length > 1) {
      const head = preRoll.shift();
      if (head) preRollSize -= head.length;
    }
  };

  const feedKws = (samples: Float32Array): void => {
    kwsStream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
    while (kws.isReady(kwsStream)) {
      kws.decode(kwsStream);
      const result = kws.getResult(kwsStream);
      if (result && result.keyword) {
        kws.reset(kwsStream);
        port.postMessage({ type: 'hit', keyword: String(result.keyword) });
      }
    }
  };

  const onPcm = (samples: Float32Array): void => {
    // 1) VAD：按 512 样本窗喂，检出人声即续 hangover；段队列即取即丢（只做门控）
    const merged = new Float32Array(vadBuffer.length + samples.length);
    merged.set(vadBuffer);
    merged.set(samples, vadBuffer.length);
    let offset = 0;
    let speech = false;
    for (; offset + VAD_WINDOW <= merged.length; offset += VAD_WINDOW) {
      vad.acceptWaveform(merged.slice(offset, offset + VAD_WINDOW));
      if (vad.isDetected()) speech = true;
      while (!vad.isEmpty()) {
        vad.front(false); // Electron/N-API external buffer 限制的教训：传 false 走拷贝
        vad.pop();
      }
    }
    vadBuffer = merged.slice(offset);
    if (speech) hangover = SPEECH_HANGOVER_SAMPLES;

    // 2) 门控：语音期（含 hangover）先冲预滚环再喂本块；静音期只进预滚环
    if (hangover > 0) {
      for (const chunk of preRoll.splice(0)) feedKws(chunk);
      preRollSize = 0;
      feedKws(samples);
      hangover = Math.max(0, hangover - samples.length);
    } else {
      pushPreRoll(samples);
    }
  };

  port.on('message', (message: { type: string; buffer?: ArrayBuffer }) => {
    // stop 消息 / 已请求停止：不再进 native 段（排队中的 PCM 一并作废），就地退出
    if (message.type === 'stop' || !enterNative()) return exitAtSafePoint();
    try {
      if (message.type === 'pcm' && message.buffer) {
        onPcm(new Float32Array(message.buffer));
      }
    } catch (error) {
      port.postMessage({ type: 'fatal', error: `KWS 解码异常：${String(error)}` });
    } finally {
      leaveNative();
    }
  });
  leaveNative();
  // createStream 期间到达的停止请求（stop 消息已排在队里）：不发 ready，直接收尾
  if (stopRequested()) return exitAtSafePoint();
  port.postMessage({ type: 'ready' });
}

main();
