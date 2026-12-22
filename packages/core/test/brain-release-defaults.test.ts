/**
 * 后台模型（brain）的**代码默认值**来自本棵树的发行口径（@cpmo/protocol release-profile.ts），
 * 由导出 overlay 整份替换成开源版 / 国内发行版那一份 —— 所以这里只能断言「两者相等」，
 * 不能钉某个具体地址（钉了另外两棵树就红）。
 *
 * 守的是：有人把端点 / 模型名重新写死回 `plugins/brain/index.ts`（那样 overlay 就换不动它了）。
 * 取值优先级（配置文件 > 配置中心(DB) > 代码默认值）不在本文件，见 services/configurable.ts
 * 与 brain-budget-defaults.test.ts：这里改的只是最低那一档。
 */
import { describe, expect, it } from 'vitest';
import { RELEASE_PROFILE } from '@cpmo/protocol';
import { brainConfigSpec } from '../src/plugins/brain';

describe('brain 代码默认值 / 发行口径', () => {
  it('endpoint 与 model 取自发行口径，API Key 恒为空串（不进发行口径，由用户自己填）', () => {
    expect(brainConfigSpec.defaults.endpoint).toBe(RELEASE_PROFILE.brain.endpoint);
    expect(brainConfigSpec.defaults.model).toBe(RELEASE_PROFILE.brain.model);
    expect(brainConfigSpec.defaults.apiKey).toBe('');
    // 发行口径本身必须是可用的两项（空端点 / 空模型名会让开箱体验变成「连不上任何模型」）
    expect(brainConfigSpec.defaults.endpoint.length).toBeGreaterThan(0);
    expect(brainConfigSpec.defaults.model.length).toBeGreaterThan(0);
  });
});
