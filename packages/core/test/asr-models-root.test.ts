/**
 * 本机转写模型根目录覆盖（CPM_ASR_MODELS_DIR）：受管沙盒组件把模型随制品放在只读共享盘（所有沙盒共用），
 * 启动器用这个环境变量把 asr 指过去；没设 / 空串回到 <数据根>/models/asr。
 */
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ENV_ASR_MODELS_DIR, PERCEPTION_MODELS_DIR, asrModelsRoot } from '../src/constants';

const saved = process.env[ENV_ASR_MODELS_DIR];

afterEach(() => {
  if (saved === undefined) delete process.env[ENV_ASR_MODELS_DIR];
  else process.env[ENV_ASR_MODELS_DIR] = saved;
});

describe('asrModelsRoot', () => {
  it('没设环境变量：<数据根>/models/asr', () => {
    delete process.env[ENV_ASR_MODELS_DIR];
    expect(asrModelsRoot()).toBe(path.join(PERCEPTION_MODELS_DIR, 'asr'));
  });

  it('空串 / 空白当没设', () => {
    process.env[ENV_ASR_MODELS_DIR] = '   ';
    expect(asrModelsRoot()).toBe(path.join(PERCEPTION_MODELS_DIR, 'asr'));
  });

  it('设了就用它（转成绝对路径，前后空白去掉）', () => {
    process.env[ENV_ASR_MODELS_DIR] = ' /opt/cfs/agent-tools/releases/cpm-harness/0.2.2/models/asr ';
    expect(asrModelsRoot()).toBe('/opt/cfs/agent-tools/releases/cpm-harness/0.2.2/models/asr');
    process.env[ENV_ASR_MODELS_DIR] = 'relative/models/asr';
    expect(asrModelsRoot()).toBe(path.resolve('relative/models/asr'));
  });
});
