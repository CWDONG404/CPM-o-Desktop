/**
 * 本机 Embedding worker（worker_threads 内运行，宿主见 local-engine.ts）。
 *
 * 用 @huggingface/transformers 的 feature-extraction pipeline（Xenova/* 仓库就是为它打包的）：
 *   tokenizer（tokenizer.json）→ ONNX（onnxruntime-node，CPU）→ mean-pool → L2 归一化。
 * 只认本机文件：模型根目录的绝对路径直接当 path_or_repo_id（3.x 直接加载走 cwd 相对/绝对路径，
 * env.localModelPath 只参与缓存查找），禁远程、关文件缓存（不写 .cache）。
 *
 * 停止握手与 asr/local-worker.ts 完全相同（STOP/BUSY SharedArrayBuffer + process.exit(0)）。
 */
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import {
  EMBED_CONTROL_BUSY,
  EMBED_CONTROL_STOP,
  type EmbedWorkerData,
  type EmbedWorkerEvent,
  type EmbedWorkerRequest,
} from './local-protocol';

/* eslint-disable @typescript-eslint/no-explicit-any */

interface FeatureTensor {
  data: Float32Array;
  dims: number[];
}

type Extractor = (texts: string[], options: { pooling: 'mean'; normalize: boolean }) => Promise<FeatureTensor>;

/** [n, dim] 的扁平张量切成 n 个独立 Float32Array（各自独占 buffer，postMessage 结构化克隆不带整块）。 */
function splitRows(tensor: FeatureTensor, expectedDim: number): Float32Array[] {
  const [rows, dim] = tensor.dims;
  if (rows === undefined || dim === undefined || tensor.dims.length !== 2) {
    throw new Error(`模型输出形状异常：[${tensor.dims.join(', ')}]，期望 [n, ${expectedDim}]`);
  }
  if (dim !== expectedDim) {
    throw new Error(`模型输出维度 ${dim} 与清单 dim=${expectedDim} 不一致（清单错误，拒绝静默裁切）`);
  }
  const result: Float32Array[] = [];
  for (let row = 0; row < rows; row += 1) {
    result.push(Float32Array.from(tensor.data.subarray(row * dim, (row + 1) * dim)));
  }
  return result;
}

async function main(): Promise<void> {
  const port = parentPort;
  if (!port) return;
  const { control, modelDir, dtype, dim, textPrefix } = workerData as EmbedWorkerData;
  const post = (event: EmbedWorkerEvent): void => port.postMessage(event);

  const leaveNative = (): void => {
    Atomics.store(control, EMBED_CONTROL_BUSY, 0);
    Atomics.notify(control, EMBED_CONTROL_BUSY);
  };
  const enterNative = (): boolean => {
    Atomics.store(control, EMBED_CONTROL_BUSY, 1);
    if (Atomics.load(control, EMBED_CONTROL_STOP) === 0) return true;
    leaveNative();
    return false;
  };
  const stopRequested = (): boolean => Atomics.load(control, EMBED_CONTROL_STOP) !== 0;
  const exitAtSafePoint = (): void => {
    leaveNative();
    process.exit(0);
  };
  const fatal = (error: string): void => {
    leaveNative();
    post({ type: 'fatal', error });
  };

  let extractor: Extractor;
  // 初始化整段是 native 段（BUSY 由宿主预置 1）
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const hf = require('@huggingface/transformers') as any;
    if (stopRequested()) return exitAtSafePoint();
    hf.env.allowRemoteModels = false;
    hf.env.allowLocalModels = true;
    hf.env.useFSCache = false;
    const startedAt = Date.now();
    extractor = (await hf.pipeline('feature-extraction', path.resolve(modelDir), {
      dtype,
      device: 'cpu',
      local_files_only: true,
    })) as Extractor;
    if (stopRequested()) return exitAtSafePoint();
    // 探针：核对输出维度与清单一致（不一致是清单错误，直接 fatal）
    splitRows(await extractor([`${textPrefix}探针`], { pooling: 'mean', normalize: true }), dim);
    const loadMs = Date.now() - startedAt;
    leaveNative();
    if (stopRequested()) return exitAtSafePoint();
    post({ type: 'ready', loadMs });
  } catch (error) {
    return fatal(`本机 Embedding 模型加载失败：${String(error instanceof Error ? error.message : error)}`);
  }

  let chain: Promise<void> = Promise.resolve();
  port.on('message', (req: EmbedWorkerRequest) => {
    if (req.type === 'stop') return exitAtSafePoint();
    if (req.type !== 'embed') return;
    const { id, texts } = req;
    // 串行执行：同一 worker 内一批接一批，避免两批并发抢 CPU
    chain = chain.then(async () => {
      if (!enterNative()) return exitAtSafePoint();
      try {
        const tensor = await extractor(texts.map((text) => `${textPrefix}${text}`), { pooling: 'mean', normalize: true });
        const embeddings = splitRows(tensor, dim);
        leaveNative();
        if (stopRequested()) return exitAtSafePoint();
        post({ type: 'result', id, embeddings });
      } catch (error) {
        leaveNative();
        post({ type: 'embed-error', id, error: String(error instanceof Error ? error.message : error) });
      }
    });
  });
}

void main();
