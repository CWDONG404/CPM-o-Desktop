/**
 * 发行口径自检（admin-web）。
 *
 * 前端不对 @cpmo/protocol 做运行时依赖（protocol 出的是 CJS，vite 不转换），
 * 所以本 app 的 `src/release-profile.ts` 是 protocol 那份的镜像；本文件钉住两份在共有字段上一致。
 * 各发行口径的具体取值由仓库根的一份测试跨全部镜像钉死——那份不进桌前包，
 * 所以这里的断言只依赖本 app 自己的源码。
 *
 * 断言口径：只做结构级 + 跨镜像一致；具体取值由 `src/release-profile.ts` 自己承载，
 * 不把端点地址或模型名写进测试夹具。
 */
import { describe, expect, it } from 'vitest';
import * as protocol from '@cpmo/protocol';
import { RELEASE_PROFILE } from '../src/release-profile';
import { contentLabellingEnabled, contentProvenanceIfLabelled } from '../src/components/compliance/contentLabel';

describe('发行口径：本棵树的镜像与 @cpmo/protocol 一致', () => {
  it('admin-web 镜像 == protocol（id / brain / 是否承担境内发行合规 / 备案编号逐条）', () => {
    expect(RELEASE_PROFILE.id).toBe(protocol.RELEASE_PROFILE.id);
    expect(RELEASE_PROFILE.brain.endpoint).toBe(protocol.RELEASE_PROFILE.brain.endpoint);
    expect(RELEASE_PROFILE.brain.model).toBe(protocol.RELEASE_PROFILE.brain.model);
    expect(RELEASE_PROFILE.cua.endpoint).toBe(protocol.RELEASE_PROFILE.cua.endpoint);
    expect(RELEASE_PROFILE.cua.model).toBe(protocol.RELEASE_PROFILE.cua.model);
    // 推荐模型清单逐条相同：设置页英文覆盖层按本镜像拼文案、中文原文按 protocol 那份拼，两边必须是同一份数据
    expect(RELEASE_PROFILE.cua.recommended).toEqual(protocol.RELEASE_PROFILE.cua.recommended);
    expect(RELEASE_PROFILE.compliance === null).toBe(protocol.RELEASE_PROFILE.compliance === null);
    expect(RELEASE_PROFILE.compliance?.filings ?? null).toEqual(protocol.RELEASE_PROFILE.compliance?.filings ?? null);
  });

  it('本棵树结构成立：id 非空、端点是 https、模型名非空、API Key 不进发行口径', () => {
    expect(RELEASE_PROFILE.id).not.toBe('');
    expect(RELEASE_PROFILE.brain.endpoint).toMatch(/^https:\/\/\S+$/);
    expect(RELEASE_PROFILE.brain.model).not.toBe('');
    expect(Object.keys(RELEASE_PROFILE.brain).sort()).toEqual(['endpoint', 'model']);
    expect(RELEASE_PROFILE.cua.endpoint).toMatch(/^https:\/\/\S+$/);
    expect(RELEASE_PROFILE.cua.model).not.toBe('');
    expect(Object.keys(RELEASE_PROFILE.cua).sort()).toEqual(['endpoint', 'model', 'recommended']);
    // 推荐清单：结构级断言（具体是哪几个模型由这棵树自己的 release-profile.ts 承载，不写进测试夹具）
    for (const pick of RELEASE_PROFILE.cua.recommended) {
      expect(Object.keys(pick).sort()).toEqual(['label', 'model']);
      expect(pick.label.trim()).not.toBe('');
      expect(pick.model.trim()).not.toBe('');
    }
    expect(new Set(RELEASE_PROFILE.cua.recommended.map((pick) => pick.model)).size).toBe(RELEASE_PROFILE.cua.recommended.length);
  });

  it('内容标识的唯一判断点：与 protocol 同口径，且等价于「有没有境内发行合规义务」', () => {
    expect(contentLabellingEnabled()).toBe(protocol.contentLabellingEnabled());
    expect(contentLabellingEnabled()).toBe(RELEASE_PROFILE.compliance !== null);
  });

  it('隐式来源标识按口径短路：不承担义务时整体回 undefined（调用方据此省略字段，不写空壳）', () => {
    const provenance = contentProvenanceIfLabelled('c1', 'mixed');
    if (contentLabellingEnabled()) {
      expect(provenance).toEqual({ schema: 'cpmo.content-provenance.v1', source: 'mixed', label: 'AI 生成', software: 'CPM-o Desktop', contentId: 'c1' });
    } else {
      expect(provenance).toBeUndefined();
    }
  });
});
