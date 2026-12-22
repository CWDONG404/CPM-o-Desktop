/**
 * 本机 Embedding 模型清单自检：下载器严格比对 SHA256（空串必失败），清单每个文件都得有 64 位十六进制哈希、
 * 正大小、至少两个下载源；dtype 与 onnx 文件名对应；安装判定按「每个文件大小一致」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EMBEDDING_LOCAL_MODEL_IDS } from '@cpmo/protocol';
import {
  EMBEDDING_LOCAL_MODELS,
  embeddingModelDir,
  embeddingModelInstalled,
  embeddingModelSizeBytes,
} from '../src/plugins/search/local-models';

const DTYPE_FILE: Record<string, string> = { int8: 'onnx/model_int8.onnx', q8: 'onnx/model_quantized.onnx' };

describe('本机 Embedding 模型清单', () => {
  it('两档 id 与 protocol 一致，每个文件都有真 SHA256 / 正大小 / 镜像 + 官方双源', () => {
    expect(Object.keys(EMBEDDING_LOCAL_MODELS).sort()).toEqual([...EMBEDDING_LOCAL_MODEL_IDS].sort());
    for (const spec of Object.values(EMBEDDING_LOCAL_MODELS)) {
      expect(spec.files.length).toBeGreaterThanOrEqual(5);
      const rels = spec.files.map((file) => file.rel);
      expect(new Set(rels).size).toBe(rels.length);
      expect(rels).toContain(DTYPE_FILE[spec.dtype]);
      for (const name of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json']) expect(rels).toContain(name);
      for (const file of spec.files) {
        expect(file.sha256, `${spec.id}/${file.rel}`).toMatch(/^[0-9a-f]{64}$/);
        expect(file.size, `${spec.id}/${file.rel}`).toBeGreaterThan(0);
        expect(file.sources.length).toBeGreaterThanOrEqual(2);
        expect(file.sources[0]).toMatch(/^https:\/\/hf-mirror\.com\//);
        expect(file.sources[1]).toMatch(/^https:\/\/huggingface\.co\//);
      }
      expect(spec.textPrefix).toBe('query: ');
      expect(embeddingModelSizeBytes(spec)).toBe(spec.files.reduce((sum, file) => sum + file.size, 0));
    }
    expect(EMBEDDING_LOCAL_MODELS['multilingual-e5-small'].dim).toBe(384);
    expect(EMBEDDING_LOCAL_MODELS['multilingual-e5-large'].dim).toBe(1024);
  });

  it('安装判定：全部文件大小一致才算已安装；少一个或大小不符都算没装', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'embed-models-'));
    try {
      const spec = EMBEDDING_LOCAL_MODELS['multilingual-e5-small'];
      const dir = embeddingModelDir(root, spec);
      expect(embeddingModelInstalled(root, spec)).toBe(false);
      for (const file of spec.files) {
        fs.mkdirSync(path.dirname(path.join(dir, file.rel)), { recursive: true });
        fs.writeFileSync(path.join(dir, file.rel), Buffer.alloc(file.size));
      }
      expect(embeddingModelInstalled(root, spec)).toBe(true);
      fs.writeFileSync(path.join(dir, 'config.json'), Buffer.alloc(1));
      expect(embeddingModelInstalled(root, spec)).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
