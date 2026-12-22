/**
 * 发行口径自检（coding-web）。
 *
 * 前端不对 @cpmo/protocol 做运行时依赖（protocol 出的是 CJS，vite 不转换），
 * 所以本 app 的 `src/release-profile.ts` 是 protocol 那份的镜像；本文件钉住两份在共有字段上一致。
 * 各发行口径的具体取值由仓库根的一份测试跨全部镜像钉死——那份不进桌前包，
 * 所以这里的断言只依赖本 app 自己的源码。
 *
 * Coding 前台不碰后台任务模型，所以这里没有 brain 段要核；要核的只有「要不要挂合规提示与备案底栏」
 * 和备案编号本身。
 */
import { describe, expect, it } from 'vitest';
import * as protocol from '@cpmo/protocol';
import { RELEASE_PROFILE } from '../src/release-profile';
import { contentLabellingEnabled } from '../src/components/compliance/contentLabel';

describe('发行口径：本棵树的镜像与 @cpmo/protocol 一致', () => {
  it('coding-web 镜像 == protocol（id / 是否承担境内发行合规 / 备案编号逐条）', () => {
    expect(RELEASE_PROFILE.id).toBe(protocol.RELEASE_PROFILE.id);
    expect(RELEASE_PROFILE.compliance === null).toBe(protocol.RELEASE_PROFILE.compliance === null);
    expect(RELEASE_PROFILE.compliance?.filings ?? null).toEqual(protocol.RELEASE_PROFILE.compliance?.filings ?? null);
  });

  it('本棵树结构成立：id 非空，且不带 brain 段（Coding 前台不碰后台任务模型）', () => {
    expect(RELEASE_PROFILE.id).not.toBe('');
    expect(Object.keys(RELEASE_PROFILE).sort()).toEqual(['compliance', 'id']);
  });

  it('内容标识的唯一判断点：与 protocol 同口径，且等价于「有没有境内发行合规义务」', () => {
    expect(contentLabellingEnabled()).toBe(protocol.contentLabellingEnabled());
    expect(contentLabellingEnabled()).toBe(RELEASE_PROFILE.compliance !== null);
  });
});
