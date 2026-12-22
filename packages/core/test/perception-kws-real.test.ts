/**
 * 唤醒词真模型用例（默认跳过；CPM_KWS_REAL=1 才跑，要 macOS 的 say 合成测试音频、要 KWS + silero VAD 模型在位）：
 *   CPM_KWS_REAL=1 pnpm -F @cpmo/core exec vitest run test/perception-kws-real.test.ts
 * 可选 CPM_KWS_REAL_MODELS=<模型目录>（布局同 perceptionModelPaths；缺省仓库 data/models，scripts/download-models.mjs 的落点）。
 *
 * 来由（0.2.58 用户反馈「喊小助手没反应」）：先证明链路本身是通的——默认唤醒词「小助手」、默认 boost / 阈值、
 * 真 kws-worker（现场转译）+ 真 sherpa-onnx-node + silero VAD 门控，按桌宠上行的块大小（2048 样本 ≈128ms）喂：
 * - 合成的「小助手」（前后带静音、跟在句首、叠词）各命中一次以上，命中标签回报原词；
 * - 近音 / 无关句子（「小猪手」、「今天天气怎么样…」）不命中。
 * 结论：0.2.58 的「叫不醒」不是引擎问题，而是「喊名字开始对话」（pet.wakeToTalk）默认关、卡片没说清（见 admin-web perception-status-card 用例）。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KWS_DEFAULT_KEYWORDS_SCORE, KWS_DEFAULT_KEYWORDS_THRESHOLD } from '../src/constants';
import { WorkerKwsEngine, pcm16ToFloat32 } from '../src/plugins/perception/kws-engine';
import { kwsKeywordLines } from '../src/plugins/perception/pinyin';
import { perceptionModelPaths } from '../src/plugins/perception';

const MODELS_DIR = process.env.CPM_KWS_REAL_MODELS ?? path.resolve(__dirname, '../../../data/models');
const PATHS = perceptionModelPaths(MODELS_DIR);
const MODELS_PRESENT = [PATHS.vad, PATHS.kws.encoder, PATHS.kws.decoder, PATHS.kws.joiner, PATHS.kws.tokens].every((file) => fs.existsSync(file));
const REAL = process.env.CPM_KWS_REAL === '1' && process.platform === 'darwin' && fs.existsSync('/usr/bin/say') && MODELS_PRESENT;
const PERCEPTION_SRC = path.resolve(__dirname, '../src/plugins/perception');
const TIMEOUT = 5 * 60_000;
/** 桌宠上行的块大小（utils/audio MIC_CHUNK_SAMPLES）。 */
const CHUNK_SAMPLES = 2_048;
/** 普通话合成音色（系统自带 Tingting；缺了 say 会报错，用例随之失败而不是静默跳过）。 */
const VOICE = 'Tingting';

const samples = {
  silence: { text: '[[slnc 1000]]小助手[[slnc 1500]]', wake: true },
  sentence: { text: '[[slnc 1000]]小助手，今天天气怎么样？[[slnc 1500]]', wake: true },
  double: { text: '[[slnc 1000]]小助手小助手[[slnc 1500]]', wake: true },
  nearMiss: { text: '[[slnc 1000]]小猪手[[slnc 1500]]', wake: false },
  unrelated: { text: '[[slnc 1000]]今天天气怎么样，我们去公园散步吧。[[slnc 1500]]', wake: false },
} as const;

let work: string;
let workerScript: string;
const audio: Record<string, Buffer> = {};

/** say 合成 → afconvert 转 16kHz mono PCM16 WAV → 取 data 块（s16le 原字节，与桌宠上行同格式）。 */
function synthesize(name: string, text: string): Buffer {
  const aiff = path.join(work, `${name}.aiff`);
  const wav = path.join(work, `${name}.wav`);
  execFileSync('/usr/bin/say', ['-v', VOICE, '-o', aiff, text]);
  execFileSync('/usr/bin/afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', aiff, wav]);
  const bytes = fs.readFileSync(wav);
  for (let offset = 12; offset + 8 <= bytes.length; ) {
    const id = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (id === 'data') return bytes.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size & 1);
  }
  throw new Error(`${wav} 没有 data 块`);
}

/** 起一个真引擎，按桌宠的块大小喂一段 PCM16（前后各补 1 秒 / 2 秒静音），返回命中的唤醒词。 */
async function spot(pcm16: Buffer): Promise<string[]> {
  const hits: string[] = [];
  const fatal: string[] = [];
  const { lines } = kwsKeywordLines(['小助手']);
  const engine = new WorkerKwsEngine({ workerScript });
  engine.start({
    modelPaths: { vadModel: PATHS.vad, encoder: PATHS.kws.encoder, decoder: PATHS.kws.decoder, joiner: PATHS.kws.joiner, tokens: PATHS.kws.tokens },
    keywordsFileContent: `${lines.join('\n')}\n`,
    keywordsScore: KWS_DEFAULT_KEYWORDS_SCORE,
    keywordsThreshold: KWS_DEFAULT_KEYWORDS_THRESHOLD,
    onHit: (keyword) => hits.push(keyword),
    onFatal: (error) => fatal.push(error),
  });
  try {
    const stream = Buffer.concat([Buffer.alloc(16_000 * 2), pcm16, Buffer.alloc(16_000 * 2 * 2)]);
    for (let offset = 0; offset < stream.length; offset += CHUNK_SAMPLES * 2) {
      engine.feed(pcm16ToFloat32(stream.subarray(offset, offset + CHUNK_SAMPLES * 2)));
    }
    // worker 串行消费：等它把排队的块解完（初始化约 1s + 解码）
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && hits.length === 0 && fatal.length === 0) await new Promise((resolve) => setTimeout(resolve, 200));
    if (hits.length === 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
  } finally {
    await engine.stop();
  }
  expect(fatal).toEqual([]);
  return hits;
}

describe.skipIf(!REAL)('唤醒词真模型：合成「小助手」按桌宠上行格式喂，命中；近音 / 无关句子不命中', () => {
  beforeAll(() => {
    // worker 转译进临时目录，旁边软链真 sherpa-onnx-node（require 就近解析到它）
    work = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-kws-real-'));
    fs.mkdirSync(path.join(work, 'node_modules'));
    fs.symlinkSync(path.resolve(__dirname, '../node_modules/sherpa-onnx-node'), path.join(work, 'node_modules', 'sherpa-onnx-node'));
    for (const name of ['kws-worker', 'kws-protocol']) {
      const source = fs.readFileSync(path.join(PERCEPTION_SRC, `${name}.ts`), 'utf-8');
      const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } });
      fs.writeFileSync(path.join(work, `${name}.js`), outputText);
    }
    workerScript = path.join(work, 'kws-worker.js');
    for (const [name, sample] of Object.entries(samples)) audio[name] = synthesize(name, sample.text);
  }, TIMEOUT);

  afterAll(() => {
    if (work !== undefined) fs.rmSync(work, { recursive: true, force: true });
  });

  for (const [name, sample] of Object.entries(samples)) {
    it(
      `${name}：${sample.wake ? '命中「小助手」' : '不命中'}`,
      async () => {
        const hits = await spot(audio[name] as Buffer);
        if (sample.wake) {
          expect(hits.length).toBeGreaterThan(0);
          expect(new Set(hits)).toEqual(new Set(['小助手']));
        } else {
          expect(hits).toEqual([]);
        }
      },
      TIMEOUT,
    );
  }
});
