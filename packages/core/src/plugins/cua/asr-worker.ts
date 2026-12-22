/**
 * CUA asr 路线的音频 worker（worker_threads）：Silero VAD 分句 + 流式 zipformer 出临时字 + SenseVoice 定稿。
 *
 * 为什么放 worker：sherpa 的识别 / VAD 都是同步 API，主线程按 128ms 实时节奏喂会把事件循环卡出 8–30ms 的尖峰。
 * - 开口（VAD isDetected）：新建流式识别流，先喂预录缓冲（默认 400ms，补上 VAD 起判前被吃掉的首字）；
 * - 说话中：每块解码一次，临时字有变化就报 partial；同一段临时字在音频时间上保持 stableMs 不变 → 报一次 stable（主线程据此提前规划）；
 * - 提前定稿（earlyMs>0）：说话中「不说了」达到 earlyMs（默认 120ms，远短于 VAD 断句的 minSilenceMs）就先用 SenseVoice 对已说部分定稿，
 *   报 early——主线程拿它提前规划；之后没再出声就把它当最终结果（断句时不再解码第二遍），出声了则作废、等下一次静音重来。
 *   「不说了」两路判，谁先到用谁：尾部能量静音（安静房间最快，约 100ms）；第二个 silero VAD（断句静音 = earlyMs）停在静音
 *   （有风扇 / 外放等底噪时能量永远不静，只能靠它，约比主 VAD 断句早 190ms）。作废看人声：VAD 重新判到说话，或能量出声而 VAD 还没判静音；
 * - 收尾（VAD 出段 = 静音达到 minSilenceMs）：SenseVoice 对整段定稿（ITN 关：数字保持汉字，和流式临时字可比），报 endpoint。
 */
import { parentPort, workerData } from 'node:worker_threads';
import { cuaTrace } from './trace';

export interface CuaAsrWorkerData {
  vadModel: string;
  vadThreshold: number;
  vadMinSilenceMs: number;
  vadMinSpeechMs: number;
  prerollMs: number;
  stableMs: number;
  streamingModel: string;
  streamingTokens: string;
  offlineModel: string;
  offlineTokens: string;
  offlineThreads: number;
  /** 尾部静音多久先提前定稿（ms，0 = 不提前）。 */
  earlyMs: number;
}

export type CuaAsrWorkerInput = { type: 'pcm'; pcm: ArrayBuffer } | { type: 'reset' } | { type: 'close' };

export type CuaAsrWorkerEvent =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | { type: 'speech_start' }
  | { type: 'partial'; text: string; stable: boolean }
  | { type: 'early'; text: string; asrMs: number }
  | { type: 'endpoint'; text: string; asrMs: number; speechMs: number; reusedEarly: boolean; quietMs: number };

const SAMPLE_RATE = 16_000;
const VAD_WINDOW = 512;
/** 提前定稿的静音判定：10ms 窗能量低于此值算静音（同交互桥 USER_VOICE_RMS_DB）。 */
const QUIET_DB = -45;
const ENERGY_WINDOW = SAMPLE_RATE / 100;
/** 提前定稿 VAD 判静音比真正说完晚多少（安静时实测约 50ms + 断句静音；只用于估算说完时刻）。 */
const EARLY_VAD_LAG_MS = 50;
/** 已说不足这么久不提前定稿（太短的多半是噪声 / 半个字）。 */
const EARLY_MIN_SPEECH_MS = 250;

interface SherpaStream {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
}
interface SherpaModule {
  Vad: new (config: unknown, bufferSeconds: number) => {
    acceptWaveform(samples: Float32Array): void;
    isDetected(): boolean;
    isEmpty(): boolean;
    front(copy?: boolean): { samples: Float32Array; start: number };
    pop(): void;
    reset(): void;
  };
  OnlineRecognizer: new (config: unknown) => {
    createStream(): SherpaStream;
    isReady(stream: SherpaStream): boolean;
    decode(stream: SherpaStream): void;
    getResult(stream: SherpaStream): { text?: string };
  };
  OfflineRecognizer: new (config: unknown) => {
    createStream(): SherpaStream;
    decode(stream: SherpaStream): void;
    getResult(stream: SherpaStream): { text?: string };
  };
}

function post(event: CuaAsrWorkerEvent): void {
  parentPort?.postMessage(event);
}

function main(): void {
  const data = workerData as CuaAsrWorkerData;
  let sherpa: SherpaModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sherpa = require('sherpa-onnx-node') as SherpaModule;
  } catch (error) {
    post({ type: 'error', message: `sherpa-onnx 不可用：${String(error instanceof Error ? error.message : error)}` });
    return;
  }
  const feat = { sampleRate: SAMPLE_RATE, featureDim: 80 };
  let vad: InstanceType<SherpaModule['Vad']>;
  /** 提前定稿用的第二个 VAD（断句静音 = earlyMs）：只看它判没判到人声，不用它出的段。 */
  let earlyVad: InstanceType<SherpaModule['Vad']> | undefined;
  let online: InstanceType<SherpaModule['OnlineRecognizer']>;
  let offline: InstanceType<SherpaModule['OfflineRecognizer']>;
  try {
    vad = new sherpa.Vad(
      {
        sileroVad: {
          model: data.vadModel,
          threshold: data.vadThreshold,
          minSpeechDuration: data.vadMinSpeechMs / 1000,
          minSilenceDuration: data.vadMinSilenceMs / 1000,
          windowSize: VAD_WINDOW,
        },
        sampleRate: SAMPLE_RATE,
      },
      30,
    );
    if (data.earlyMs > 0) {
      earlyVad = new sherpa.Vad(
        {
          sileroVad: {
            model: data.vadModel,
            threshold: data.vadThreshold,
            minSpeechDuration: data.vadMinSpeechMs / 1000,
            minSilenceDuration: data.earlyMs / 1000,
            windowSize: VAD_WINDOW,
          },
          sampleRate: SAMPLE_RATE,
        },
        30,
      );
    }
    online = new sherpa.OnlineRecognizer({
      featConfig: feat,
      modelConfig: { zipformer2Ctc: { model: data.streamingModel }, tokens: data.streamingTokens, numThreads: 1, provider: 'cpu', debug: 0 },
      decodingMethod: 'greedy_search',
      enableEndpoint: 0,
    });
    offline = new sherpa.OfflineRecognizer({
      featConfig: feat,
      modelConfig: {
        senseVoice: { model: data.offlineModel, language: 'zh', useInverseTextNormalization: 0 },
        tokens: data.offlineTokens,
        numThreads: data.offlineThreads,
        provider: 'cpu',
        debug: 0,
      },
      decodingMethod: 'greedy_search',
    });
  } catch (error) {
    post({ type: 'error', message: `模型加载失败：${String(error instanceof Error ? error.message : error)}` });
    return;
  }

  const prerollSamples = Math.round((data.prerollMs / 1000) * SAMPLE_RATE);
  const stableSamples = Math.round((data.stableMs / 1000) * SAMPLE_RATE);
  let preroll = new Float32Array(0);
  let pending = new Float32Array(0);
  let speaking = false;
  let stream: SherpaStream | undefined;
  let lastText = '';
  let samplesSinceChange = 0;
  let stableReported = '';
  /** 本句（含预录缓冲）的音频、尾部静音长度、提前定稿结果（出声即作废）。 */
  let utterance = new Float32Array(0);
  let trailingQuietMs = 0;
  let earlyText: string | undefined;
  let earlyTried = false;
  /** 提前定稿 VAD：本句里判到过人声、当前判为静音、静音判定以来过了多久（ms）。 */
  let earlyVoiced = false;
  let earlyVadQuiet = false;
  let earlyVadQuietMs = 0;

  const resetEarly = (): void => {
    earlyText = undefined;
    earlyTried = false;
  };

  /** 本句里「说完」到现在多久：能量静音长度，或 VAD 判静音以来 + 它的判定滞后，取大的。 */
  const quietSoFar = (): number => Math.max(trailingQuietMs, earlyVadQuiet ? earlyVadQuietMs + data.earlyMs + EARLY_VAD_LAG_MS : 0);

  /** 提前定稿 VAD 喂一个窗：重新判到人声 → 作废提前定稿；从人声转静音 → 记下（之后可提前定稿）。 */
  const trackEarlyVad = (window: Float32Array): void => {
    if (earlyVad === undefined) return;
    earlyVad.acceptWaveform(window);
    while (!earlyVad.isEmpty()) earlyVad.pop();
    const detected = earlyVad.isDetected();
    if (detected) {
      if (earlyVadQuiet) resetEarly();
      earlyVoiced = true;
      earlyVadQuiet = false;
      earlyVadQuietMs = 0;
    } else if (earlyVoiced) {
      if (earlyVadQuiet) earlyVadQuietMs += (window.length / SAMPLE_RATE) * 1000;
      earlyVadQuiet = true;
    }
  };

  const decodeOffline = (samples: Float32Array): { text: string; ms: number } => {
    const startedAt = performance.now();
    const offStream = offline.createStream();
    offStream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
    offline.decode(offStream);
    return { text: String(offline.getResult(offStream).text ?? '').trim(), ms: performance.now() - startedAt };
  };

  /** 按 10ms 窗更新尾部静音；出声则作废提前定稿。 */
  const trackEnergy = (chunk: Float32Array): void => {
    for (let i = 0; i < chunk.length; i += ENERGY_WINDOW) {
      const end = Math.min(i + ENERGY_WINDOW, chunk.length);
      let sum = 0;
      for (let j = i; j < end; j += 1) sum += (chunk[j] ?? 0) * (chunk[j] ?? 0);
      const db = 10 * Math.log10(sum / Math.max(1, end - i) + 1e-12);
      if (db > QUIET_DB) {
        trailingQuietMs = 0;
        // 有底噪时能量永远不静：VAD 已判静音就不因能量作废（真出声了 VAD 会重新判到人声）
        if (!earlyVadQuiet) resetEarly();
      } else {
        trailingQuietMs += ((end - i) / SAMPLE_RATE) * 1000;
      }
    }
  };

  const append = (a: Float32Array, b: Float32Array): Float32Array => {
    const out = new Float32Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };

  const feed = (pcm: ArrayBuffer): void => {
    const ints = new Int16Array(pcm);
    const chunk = new Float32Array(ints.length);
    for (let i = 0; i < ints.length; i += 1) chunk[i] = (ints[i] ?? 0) / 32768;
    // 预录缓冲：只留最近 prerollMs
    preroll = append(preroll, chunk);
    if (preroll.length > prerollSamples) preroll = preroll.slice(preroll.length - prerollSamples);
    pending = append(pending, chunk);
    let startedThisChunk = false;
    let offset = 0;
    for (; offset + VAD_WINDOW <= pending.length; offset += VAD_WINDOW) {
      const window = pending.slice(offset, offset + VAD_WINDOW);
      vad.acceptWaveform(window);
      trackEarlyVad(window);
      if (vad.isDetected() && !speaking) {
        speaking = true;
        startedThisChunk = true;
        stream = online.createStream();
        stream.acceptWaveform({ samples: preroll, sampleRate: SAMPLE_RATE });
        lastText = '';
        samplesSinceChange = 0;
        stableReported = '';
        utterance = preroll.slice();
        trailingQuietMs = 0;
        resetEarly();
        earlyVoiced = earlyVad?.isDetected() === true;
        earlyVadQuiet = false;
        earlyVadQuietMs = 0;
        post({ type: 'speech_start' });
      }
      while (!vad.isEmpty()) {
        const segment = vad.front(false);
        vad.pop();
        const speechMs = (segment.samples.length / SAMPLE_RATE) * 1000;
        // quietMs：断句时距说完已过去多久（计时用；能量 / 提前定稿 VAD 两路估计取大的）
        const quietMs = Math.round(quietSoFar());
        if (earlyText !== undefined) {
          // 提前定稿之后没再出声：它就是最终结果
          post({ type: 'endpoint', text: earlyText, asrMs: 0, speechMs, reusedEarly: true, quietMs });
        } else {
          const result = decodeOffline(segment.samples);
          post({ type: 'endpoint', text: result.text, asrMs: result.ms, speechMs, reusedEarly: false, quietMs });
        }
        speaking = false;
        stream = undefined;
        resetEarly();
        earlyVoiced = false;
        earlyVadQuiet = false;
      }
    }
    pending = pending.slice(offset);
    if (speaking && stream !== undefined) {
      // 开口那一块已含在预录缓冲里（开口时整段喂过），不重复喂；之后逐块喂
      if (!startedThisChunk) {
        stream.acceptWaveform({ samples: chunk, sampleRate: SAMPLE_RATE });
        utterance = append(utterance, chunk);
        trackEnergy(chunk);
      }
      while (online.isReady(stream)) online.decode(stream);
      const text = String(online.getResult(stream).text ?? '').trim();
      if (text !== lastText) {
        lastText = text;
        samplesSinceChange = 0;
        if (text !== '') post({ type: 'partial', text, stable: false });
      } else {
        samplesSinceChange += chunk.length;
        if (text !== '' && samplesSinceChange >= stableSamples && stableReported !== text) {
          stableReported = text;
          post({ type: 'partial', text, stable: true });
        }
      }
      if (
        data.earlyMs > 0 &&
        !earlyTried &&
        (trailingQuietMs >= data.earlyMs || earlyVadQuiet) &&
        (utterance.length / SAMPLE_RATE) * 1000 - quietSoFar() >= EARLY_MIN_SPEECH_MS
      ) {
        earlyTried = true;
        cuaTrace('early_detect', `quiet=${Math.round(quietSoFar())} by=${trailingQuietMs >= data.earlyMs ? 'energy' : 'vad'}`);
        const result = decodeOffline(utterance);
        cuaTrace('early_decoded', `ms=${Math.round(result.ms)}`);
        if (result.text !== '') {
          earlyText = result.text;
          post({ type: 'early', text: result.text, asrMs: result.ms });
        }
      }
    }
  };

  parentPort?.on('message', (message: CuaAsrWorkerInput) => {
    try {
      if (message.type === 'pcm') feed(message.pcm);
      else if (message.type === 'reset') {
        vad.reset();
        earlyVad?.reset();
        speaking = false;
        stream = undefined;
        pending = new Float32Array(0);
        resetEarly();
        earlyVoiced = false;
        earlyVadQuiet = false;
      } else if (message.type === 'close') process.exit(0);
    } catch (error) {
      post({ type: 'error', message: String(error instanceof Error ? error.message : error) });
    }
  });
  post({ type: 'ready' });
}

main();
