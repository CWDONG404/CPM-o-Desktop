/**
 * 本机 Embedding 引擎真机用例：只在机器上已装默认档模型时跑（CI / 没下载过的机器自动跳过）。
 * 跑真 worker（@huggingface/transformers + onnxruntime-node）：维度 384、L2 归一化、语义相近 > 不相近、
 * 退役握手不挂进程。
 */
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PERCEPTION_MODELS_DIR } from '../src/constants';
import { LocalEmbeddingEngine } from '../src/plugins/search/local-engine';
import { EMBEDDING_LOCAL_MODELS, embeddingModelDir, embeddingModelInstalled } from '../src/plugins/search/local-models';

const ROOT = path.join(PERCEPTION_MODELS_DIR, 'embedding');
const SPEC = EMBEDDING_LOCAL_MODELS['multilingual-e5-small'];
const installed = embeddingModelInstalled(ROOT, SPEC);
// worker 走编译产物（src 是 TS，Worker 不能直接跑）；没 build 过也跳过
const workerScript = path.resolve(__dirname, '../dist/plugins/search/local-worker.js');
const canRun = installed && require('node:fs').existsSync(workerScript);

const cos = (a: Float32Array, b: Float32Array): number => a.reduce((sum, value, index) => sum + value * (b[index] ?? 0), 0);

describe.skipIf(!canRun)('本机 Embedding 引擎（真模型，已安装机器才跑）', () => {
  const engine = new LocalEmbeddingEngine({ workerScript, idleReleaseMs: 0 });
  afterAll(async () => {
    await engine.stop();
  });

  it('e5-small：384 维、单位范数、同义中文/跨语言相近，异主题远；worker 就绪后 status=ready', async () => {
    engine.configure({
      modelId: SPEC.id,
      key: 'test',
      modelDir: embeddingModelDir(ROOT, SPEC),
      dtype: SPEC.dtype,
      dim: SPEC.dim,
      textPrefix: SPEC.textPrefix,
    });
    const [weather, weather2, code, weatherEn] = await engine.embed([
      '明天北京天气怎么样',
      '后天的天气预报',
      '帮我修一下这段 TypeScript 代码的报错',
      'What is the weather like tomorrow in Beijing?',
    ]);
    expect(weather).toBeInstanceOf(Float32Array);
    expect(weather?.length).toBe(384);
    expect(Math.abs(Math.sqrt(cos(weather!, weather!)) - 1)).toBeLessThan(1e-3);
    expect(cos(weather!, weather2!)).toBeGreaterThan(cos(weather!, code!));
    expect(cos(weather!, weatherEn!)).toBeGreaterThan(cos(weather!, code!));
    const status = engine.status();
    expect(status.state).toBe('ready');
    if (status.state === 'ready') expect(status.loadMs).toBeGreaterThan(0);
  }, 120_000);
});
