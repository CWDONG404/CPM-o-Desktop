/**
 * 本机 Embedding 模型清单（@huggingface/transformers feature-extraction + onnxruntime-node CPU 推理）。
 *
 * 两档（文件来自 HF Xenova/* 官方 ONNX 转换仓，经 hf-mirror 下载、huggingface.co 兜底）：
 * - multilingual-e5-small int8（默认，启动自动下载）：模型 112.6MB + tokenizer 16.3MB ≈ 129MB，384 维，常驻约 250MB。
 * - multilingual-e5-large q8（可选，手动下载）：模型 535.7MB + tokenizer 16.3MB ≈ 552MB，1024 维，常驻约 900MB。
 *   （Xenova/multilingual-e5-large 仓库没有 int8 版，只有 q8 = model_quantized.onnx。）
 *
 * 维度不同的模型之间切换时 memory_l2_vec（vec0 虚表维度固定）由 SearchCenter.ensureVecDim 自动重建。
 * 大小与 SHA256 2026-10-09 取自 hf-mirror 实际文件（LFS 大文件 = X-Linked-ETag，小文件 = 下载后 shasum -a 256）。
 * 下载器严格比对 SHA256（asr/local-download.ts），清单里不允许空串。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { EmbeddingLocalModelId } from '@cpmo/protocol';
import type { EmbeddingModelDtype } from './local-protocol';

export interface EmbeddingModelFile {
  rel: string;
  size: number;
  sha256: string;
  sources: readonly string[];
}

export interface EmbeddingLocalModelSpec {
  id: EmbeddingLocalModelId;
  dirName: string;
  label: string;
  /** 向量维度（= 模型 hidden_size；worker 加载后用探针核对）。 */
  dim: number;
  /** transformers.js 权重精度档（决定加载 onnx/ 下哪个文件）。 */
  dtype: EmbeddingModelDtype;
  /** e5 系列要求的文本前缀（对称检索两侧都用 "query: "）。 */
  textPrefix: string;
  /** 加载后常驻内存估算（MB）。 */
  residentMb: number;
  /** 必须齐备的文件（config / tokenizer 三件 / onnx 权重）。 */
  files: readonly EmbeddingModelFile[];
}

const sources = (repo: string, file: string): readonly string[] => [
  `https://hf-mirror.com/${repo}/resolve/main/${file}`,
  `https://huggingface.co/${repo}/resolve/main/${file}`,
];

const file = (repo: string, rel: string, size: number, sha256: string): EmbeddingModelFile => ({
  rel,
  size,
  sha256,
  sources: sources(repo, rel),
});

const E5_SMALL_REPO = 'Xenova/multilingual-e5-small';
const E5_LARGE_REPO = 'Xenova/multilingual-e5-large';

/** e5 对称检索前缀（query/passage 都用 query:，见 intfloat/multilingual-e5 README）。 */
export const E5_TEXT_PREFIX = 'query: ';

export const EMBEDDING_LOCAL_MODELS: Readonly<Record<EmbeddingLocalModelId, EmbeddingLocalModelSpec>> = {
  'multilingual-e5-small': {
    id: 'multilingual-e5-small',
    dirName: 'xenova-multilingual-e5-small-int8',
    label: 'multilingual-e5-small int8（129MB，384维）',
    dim: 384,
    dtype: 'int8',
    textPrefix: E5_TEXT_PREFIX,
    residentMb: 250,
    files: [
      file(E5_SMALL_REPO, 'config.json', 658, 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1'),
      file(E5_SMALL_REPO, 'tokenizer.json', 17_082_730, '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'),
      file(E5_SMALL_REPO, 'tokenizer_config.json', 443, 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b'),
      file(E5_SMALL_REPO, 'special_tokens_map.json', 167, 'd05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7'),
      file(E5_SMALL_REPO, 'onnx/model_int8.onnx', 118_054_593, '4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c'),
    ],
  },
  'multilingual-e5-large': {
    id: 'multilingual-e5-large',
    dirName: 'xenova-multilingual-e5-large-q8',
    label: 'multilingual-e5-large q8（552MB，1024维）',
    dim: 1024,
    dtype: 'q8',
    textPrefix: E5_TEXT_PREFIX,
    residentMb: 900,
    files: [
      file(E5_LARGE_REPO, 'config.json', 792, 'b509e517b78bc01ce8fba4827592354df3fd1b3e077fe663fb58b6b7bddd0751'),
      file(E5_LARGE_REPO, 'tokenizer.json', 17_082_660, '62c24cdc13d4c9952d63718d6c9fa4c287974249e16b7ade6d5a85e7bbb75626'),
      file(E5_LARGE_REPO, 'tokenizer_config.json', 418, 'efb5c0d09722e5fe59a462cd2a9976ee216d55b037597d997cd3fe833216da15'),
      file(E5_LARGE_REPO, 'special_tokens_map.json', 280, '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f'),
      file(E5_LARGE_REPO, 'onnx/model_quantized.onnx', 561_768_762, '0a8d65db9a36f810ba5da15249f13145fcdc7890e6656f1fd38cd8b7c4db1fca'),
    ],
  },
};

export function embeddingModelDir(root: string, spec: EmbeddingLocalModelSpec): string {
  return path.join(root, spec.dirName);
}

export function embeddingModelFiles(spec: EmbeddingLocalModelSpec): readonly EmbeddingModelFile[] {
  return spec.files;
}

/** 文件齐备（每个文件大小与清单一致；SHA256 在下载落盘前已校验）。 */
export function embeddingModelInstalled(root: string, spec: EmbeddingLocalModelSpec): boolean {
  const dir = embeddingModelDir(root, spec);
  return spec.files.every((entry) => {
    try {
      return fs.statSync(path.join(dir, entry.rel)).size === entry.size;
    } catch {
      return false;
    }
  });
}

export function embeddingModelSizeBytes(spec: EmbeddingLocalModelSpec): number {
  return spec.files.reduce((sum, entry) => sum + entry.size, 0);
}
