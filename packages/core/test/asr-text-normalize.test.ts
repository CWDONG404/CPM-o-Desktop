/**
 * 本机转写准确率（第三期 a）：
 * - normalizeCountWords：SenseVoice ITN 把量词前的小数目写成阿拉伯数字（「帮我写1个AI介绍的HTML」）→ 窄范围改回「一 / 两」；
 *   多位数 / 小数 / 分数 / 编号 / 英文串里的、序数「第2个」、日期时间（1月1号、下午1点）、3 及以上一律不动；
 * - asr.localLanguage：默认 zh 传给 SenseVoice（auto 在短句上误判日语），改语种换 worker；Paraformer 配置不带语种；
 * - AsrCenter：本机结果与「外部失败改用本机」的结果都过后处理；外部服务的结果原样。
 */
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASR_LOCAL_MODELS, asrRecognizerConfig } from '../src/plugins/asr/local-models';
import { normalizeCountWords } from '../src/plugins/asr/text-normalize';
import { AsrTestBed, fakeEngine, installFakeModel } from './fixtures/asr-harness';

const bed = new AsrTestBed();

afterEach(async () => {
  await bed.cleanup();
  vi.restoreAllMocks();
});

describe('normalizeCountWords', () => {
  it('10-04 用户样本与合成语音复现的几种：单独的 1 / 2 + 计数量词改回汉字', () => {
    const cases: Array<[string, string]> = [
      ['帮我写1个AI介绍的HTML并且打开。', '帮我写一个AI介绍的HTML并且打开。'],
      ['打开1个PDF文件。', '打开一个PDF文件。'],
      ['帮我做2个PPT。', '帮我做两个PPT。'],
      ['用1个GPU跑1下。', '用一个GPU跑一下。'],
      ['第1个和第2个都要。', '第一个和第2个都要。'],
      ['1个1个来，1次2遍。', '一个一个来，一次两遍。'],
      ['，1张票', '，一张票'],
    ];
    for (const [input, output] of cases) expect([input, normalizeCountWords(input)]).toEqual([input, output]);
  });

  it('不动：多位数、小数、分数、比例、编号、英文串、日期时间、3 及以上', () => {
    for (const text of ['给我11个PPT', '有120个人', '1.5个小时', '1/2个', '5:1个', 'GPT-2个', 'v1个版本', 'A1个', '1月1号放假', '下午1点开会', '1天', '2层', '我要3个PDF文件', '一个一个来']) {
      expect(normalizeCountWords(text)).toBe(text);
    }
  });
});

describe('asr.localLanguage', () => {
  it('SenseVoice 配置带语种（缺省 zh），Paraformer 不带', () => {
    const sv = asrRecognizerConfig(ASR_LOCAL_MODELS['sensevoice-small'], '/m', 2) as { modelConfig: { senseVoice: { language: string; useInverseTextNormalization: number } } };
    expect(sv.modelConfig.senseVoice).toMatchObject({ language: 'zh', useInverseTextNormalization: 1 });
    const auto = asrRecognizerConfig(ASR_LOCAL_MODELS['sensevoice-small'], '/m', 2, 'auto') as { modelConfig: { senseVoice: { language: string } } };
    expect(auto.modelConfig.senseVoice.language).toBe('auto');
    const pf = asrRecognizerConfig(ASR_LOCAL_MODELS['paraformer-zh-small'], '/m', 2, 'en') as { modelConfig: Record<string, unknown> };
    expect(pf.modelConfig.paraformer).toBeDefined();
    expect(JSON.stringify(pf)).not.toContain('language');
  });

  it('默认 zh 传给引擎；改语种换 worker（装配键变了）', async () => {
    const engine = fakeEngine();
    const modelsRoot = path.join(bed.tempDir('cpm-asr-lang-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    const ctx = await bed.create({ localEngine: engine, modelsRoot, totalMemoryBytes: 32 * 1024 ** 3 });
    expect(ctx.asr.config.localLanguage).toBe('zh');
    const first = engine.targets.at(-1);
    expect((first?.recognizerConfig as { modelConfig: { senseVoice: { language: string } } }).modelConfig.senseVoice.language).toBe('zh');
    ctx.configCenter.set('asr', 'localLanguage', 'auto');
    const second = engine.targets.at(-1);
    expect(second?.key).not.toBe(first?.key);
    expect((second?.recognizerConfig as { modelConfig: { senseVoice: { language: string } } }).modelConfig.senseVoice.language).toBe('auto');
  });
});

describe('AsrCenter 后处理范围', () => {
  it('本机结果过后处理；外部失败改用本机的也过；外部服务的结果原样', async () => {
    const engine = fakeEngine(['帮我写1个AI介绍的HTML。', '打开1个PDF。']);
    const modelsRoot = path.join(bed.tempDir('cpm-asr-norm-'), 'asr');
    installFakeModel(modelsRoot, 'sensevoice-small');
    let remoteOk = true;
    const fetchImpl = vi.fn(async () => (remoteOk ? new Response(JSON.stringify({ text: '外部给的1个结果' })) : new Response('boom', { status: 500 }))) as unknown as typeof fetch;
    const ctx = await bed.create({ localEngine: engine, fetchImpl, modelsRoot, totalMemoryBytes: 32 * 1024 ** 3 });
    expect(await ctx.asr.transcribe(bed.wav())).toBe('帮我写一个AI介绍的HTML。');
    ctx.configCenter.setMany('asr', { provider: 'remote', endpoint: 'http://asr.local/v1' });
    expect(await ctx.asr.transcribe(bed.wav())).toBe('外部给的1个结果');
    remoteOk = false;
    expect(await ctx.asr.transcribe(bed.wav())).toBe('打开一个PDF。');
  });
});
