/**
 * 本机转写模型清单（sherpa-onnx 离线识别）：目录布局、文件体积与 SHA256、下载源、sherpa 识别器配置。
 *
 * 选型（M5 实测，见 docs/asr.md）：
 * - sensevoice-small：SenseVoice-Small int8 **2024-07-17 原版**（模型元数据 comment=iic/SenseVoiceSmall）。
 *   228MiB，加载后常驻约 840MB，一句话 50–135ms 出字，中文字错率约 0.9%，自带标点与数字规整。
 *   ⚠️ 不能换成 sherpa 的「2025-09-09」包：那是 ASLP-lab/WSYue-ASR 的粤语微调版，普通话会被标成粤语且没有标点。
 * - paraformer-zh-small：Paraformer 中文 small int8（2024-03-09）。78MiB，常驻约 360MB，没有标点；
 *   内存 ≤8GB 的机器 auto 默认用它。
 *
 * 文件哈希 2026-10-02 从两个源各实际下载一次、本机 shasum -a 256 算得（两源逐字节一致），写死在这里：
 * 下载器只认这些哈希。下载源按顺序回退：hf-mirror（HF 官方仓库 csukuangfj/* 的国内镜像）→ ModelScope
 * （pengzhendong/* 转存）。GitHub release 直连实测约 34KB/s，不列入。
 * 许可：FunASR 模型许可下由我们托管算不算再分发尚未确认，所以只让客户端从公开源直接下载，不随包、不自托管。
 *
 * 流式模型（两遍式第一遍，只出临时字，定稿仍由上面的离线模型出）：
 * - zipformer-ctc-small-zh：k2-fsa icefall 流式 zipformer2-CTC small 中文 int8（2025-04-01），25MiB，常驻约 130MB，
 *   1 线程实时节奏约单核 3%（调研 REPORT §9），无标点、精度不如离线模型——所以只做临时字。
 *   哈希 2026-10-04 从 hf-mirror（csukuangfj 官方仓）与 ModelScope（liaowenbin 转存）各下载一次算得，两源逐字节一致；
 *   ModelScope 转存仓的文件 API 给的 sha256 也一致。许可同样未确认（k2-fsa/sherpa-onnx issue #3915），同样只从公开源下载。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AsrLocalLanguage, AsrLocalModelChoice, AsrLocalModelId, AsrModelId, AsrStreamingModelId } from '@cpmo/protocol';

export interface AsrModelFile {
  /** 相对模型目录的文件名。 */
  rel: string;
  size: number;
  sha256: string;
  /** 下载源（按顺序回退）。 */
  sources: readonly string[];
}

export interface AsrLocalModelSpec {
  id: AsrModelId;
  /** <数据根>/models/asr/ 下的目录名（= 上游模型名，带版本）。 */
  dirName: string;
  label: string;
  origin: string;
  /** 加载后常驻内存估算（MB）。 */
  residentMb: number;
  punctuation: boolean;
  languages: string;
  /** sense-voice / paraformer = 离线（定稿）；zipformer2-ctc = 流式（临时字）。 */
  kind: 'sense-voice' | 'paraformer' | 'zipformer2-ctc';
  model: AsrModelFile;
  tokens: AsrModelFile;
}

const HF_MIRROR = (repo: string, file: string): string => `https://hf-mirror.com/${repo}/resolve/main/${file}`;
const MODELSCOPE = (repo: string, file: string): string => `https://modelscope.cn/models/${repo}/resolve/master/${file}`;

const SENSEVOICE_HF = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
const SENSEVOICE_MS = 'pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue';
const PARAFORMER_HF = 'csukuangfj/sherpa-onnx-paraformer-zh-small-2024-03-09';
const PARAFORMER_MS = 'pengzhendong/sherpa-onnx-paraformer-zh-small';
const ZIPFORMER_CTC_HF = 'csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01';
const ZIPFORMER_CTC_MS = 'liaowenbin/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8';

export const ASR_LOCAL_MODELS: Readonly<Record<AsrLocalModelId, AsrLocalModelSpec>> = {
  'sensevoice-small': {
    id: 'sensevoice-small',
    dirName: 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    label: 'SenseVoice-Small int8（2024-07-17）',
    origin: 'FunAudioLLM/SenseVoice（iic/SenseVoiceSmall）→ sherpa-onnx 导出 csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17',
    residentMb: 840,
    punctuation: true,
    languages: '中文 / 英文 / 日文 / 韩文 / 粤语',
    kind: 'sense-voice',
    model: {
      rel: 'model.int8.onnx',
      size: 239_233_841,
      sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
      sources: [HF_MIRROR(SENSEVOICE_HF, 'model.int8.onnx'), MODELSCOPE(SENSEVOICE_MS, 'model.int8.onnx')],
    },
    tokens: {
      rel: 'tokens.txt',
      size: 315_894,
      sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
      sources: [HF_MIRROR(SENSEVOICE_HF, 'tokens.txt'), MODELSCOPE(SENSEVOICE_MS, 'tokens.txt')],
    },
  },
  'paraformer-zh-small': {
    id: 'paraformer-zh-small',
    dirName: 'sherpa-onnx-paraformer-zh-small-2024-03-09',
    label: 'Paraformer 中文 small int8（2024-03-09）',
    origin: 'crazyant/speech_paraformer_asr_nat-zh-cn-16k-common-vocab8358-onnx → sherpa-onnx 导出 csukuangfj/sherpa-onnx-paraformer-zh-small-2024-03-09',
    residentMb: 360,
    punctuation: false,
    languages: '中文 / 英文',
    kind: 'paraformer',
    model: {
      rel: 'model.int8.onnx',
      size: 81_828_675,
      sha256: '3ef6c19369b912f7caf3cef8e545c5ccd1a33d9d7ec792a46668dc41c4b229ec',
      sources: [HF_MIRROR(PARAFORMER_HF, 'model.int8.onnx'), MODELSCOPE(PARAFORMER_MS, 'model.int8.onnx')],
    },
    tokens: {
      rel: 'tokens.txt',
      size: 75_352,
      sha256: '4b2d964e18b9cf139b473003b6698fb2ed9a2a5ec55b93daa677b28f578897aa',
      sources: [HF_MIRROR(PARAFORMER_HF, 'tokens.txt'), MODELSCOPE(PARAFORMER_MS, 'tokens.txt')],
    },
  },
};

/** 流式模型（两遍式第一遍；asr.streaming）。 */
export const ASR_STREAMING_MODEL_ID: AsrStreamingModelId = 'zipformer-ctc-small-zh';

export const ASR_STREAMING_MODELS: Readonly<Record<AsrStreamingModelId, AsrLocalModelSpec>> = {
  'zipformer-ctc-small-zh': {
    id: 'zipformer-ctc-small-zh',
    dirName: 'sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01',
    label: 'Zipformer 流式 CTC 中文 small int8（2025-04-01）',
    origin: 'k2-fsa icefall csukuangfj/icefall-streaming-zipformer-small-ctc-zh-2025-04-01 → sherpa-onnx 导出 csukuangfj/sherpa-onnx-streaming-zipformer-small-ctc-zh-int8-2025-04-01',
    residentMb: 130,
    punctuation: false,
    languages: '中文',
    kind: 'zipformer2-ctc',
    model: {
      rel: 'model.int8.onnx',
      size: 26_342_340,
      sha256: '68c9c943840f7d9cf3e8a4970ba50f404feb5277f611fa82b7e72267786fa84a',
      sources: [HF_MIRROR(ZIPFORMER_CTC_HF, 'model.int8.onnx'), MODELSCOPE(ZIPFORMER_CTC_MS, 'model.int8.onnx')],
    },
    tokens: {
      rel: 'tokens.txt',
      size: 13_366,
      sha256: '6fed8c6c248516f38e7faa19404b57413e8ce259f1cbc1fa4aebc86eac32fdfd',
      sources: [HF_MIRROR(ZIPFORMER_CTC_HF, 'tokens.txt'), MODELSCOPE(ZIPFORMER_CTC_MS, 'tokens.txt')],
    },
  },
};

/** 下载 / 删除 / 状态认的全部模型（离线 + 流式）。 */
export const ASR_ALL_MODELS: Readonly<Record<AsrModelId, AsrLocalModelSpec>> = { ...ASR_LOCAL_MODELS, ...ASR_STREAMING_MODELS };

/** 内存不超过这个数（8GB 机器报 8GiB，留一点余量）时 auto 选 Paraformer。 */
export const ASR_LOW_MEMORY_BYTES = 8.5 * 1024 ** 3;

/** auto 选哪个：内存 ≤8GB → Paraformer（常驻约 360MB），其余 SenseVoice（带标点）。 */
export function autoAsrModelId(totalMemoryBytes: number = os.totalmem()): AsrLocalModelId {
  return totalMemoryBytes <= ASR_LOW_MEMORY_BYTES ? 'paraformer-zh-small' : 'sensevoice-small';
}

export function resolveAsrModelId(choice: AsrLocalModelChoice, totalMemoryBytes?: number): AsrLocalModelId {
  return choice === 'auto' ? autoAsrModelId(totalMemoryBytes) : choice;
}

export function asrModelFiles(spec: AsrLocalModelSpec): AsrModelFile[] {
  return [spec.model, spec.tokens];
}

export function asrModelDir(modelsRoot: string, spec: AsrLocalModelSpec): string {
  return path.join(modelsRoot, spec.dirName);
}

export function asrModelSizeBytes(spec: AsrLocalModelSpec): number {
  return asrModelFiles(spec).reduce((sum, file) => sum + file.size, 0);
}

/** 文件齐备：每个文件都在且体积一致（SHA256 在下载时已校验，启动 / 体检时不再整文件重算）。 */
export function asrModelInstalled(modelsRoot: string, spec: AsrLocalModelSpec): boolean {
  const dir = asrModelDir(modelsRoot, spec);
  return asrModelFiles(spec).every((file) => {
    try {
      return fs.statSync(path.join(dir, file.rel)).size === file.size;
    } catch {
      return false;
    }
  });
}

/** 解码线程数：1–8，且不超过本机逻辑核数。 */
export function clampAsrThreads(threads: number, cpus: number = os.availableParallelism?.() ?? os.cpus().length): number {
  const ceiling = Math.max(1, Math.min(8, cpus));
  return Math.max(1, Math.min(ceiling, Math.trunc(threads)));
}

/**
 * sherpa-onnx OfflineRecognizer 配置（worker 原样传给构造函数）。
 * 固定 CPU：CoreML 对 int8 模型更慢，Paraformer 长音频峰值内存可到 9GB（实测）。
 * SenseVoice 语种默认 zh（asr.localLanguage）：auto 在短句上会误判成日语 / 粤语（2026-10-04 真人样本，见 docs/asr.md §6）；
 * 数字规整（ITN）保持开：标点、英文大小写（AI / HTML）都靠它，它把「一个」写成「1个」的毛病由 text-normalize.ts 窄范围修回。
 */
export function asrRecognizerConfig(spec: AsrLocalModelSpec, modelsRoot: string, numThreads: number, language: AsrLocalLanguage = 'zh'): Record<string, unknown> {
  const dir = asrModelDir(modelsRoot, spec);
  const model = path.join(dir, spec.model.rel);
  const modelConfig =
    spec.kind === 'sense-voice'
      ? { senseVoice: { model, language, useInverseTextNormalization: 1 } }
      : { paraformer: { model } };
  return {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: { ...modelConfig, tokens: path.join(dir, spec.tokens.rel), numThreads, provider: 'cpu', debug: 0 },
    decodingMethod: 'greedy_search',
  };
}

/**
 * sherpa-onnx OnlineRecognizer 配置（流式 worker 原样传给构造函数）：固定 1 线程（2 线程 CPU 多约 70%、单片延迟只降几 ms，
 * 调研 REPORT §9）、CPU、不开端点检测（分段由录音插件的能量 VAD 决定，流式只管出临时字）。
 */
export function asrStreamingRecognizerConfig(spec: AsrLocalModelSpec, modelsRoot: string): Record<string, unknown> {
  const dir = asrModelDir(modelsRoot, spec);
  return {
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: { zipformer2Ctc: { model: path.join(dir, spec.model.rel) }, tokens: path.join(dir, spec.tokens.rel), numThreads: 1, provider: 'cpu', debug: 0 },
    decodingMethod: 'greedy_search',
    enableEndpoint: 0,
  };
}
