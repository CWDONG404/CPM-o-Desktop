/**
 * 发行口径（coding-web 唯一一份）—— 公开版。
 *
 * 前端约定不对 @cpmo/protocol 做运行时依赖（protocol 出的是 CJS，vite 不转换），所以共有字段在此镜像
 * `packages/protocol/src/release-profile.ts`。两边一致由 `apps/coding-web/test/release-profile.test.ts` 钉住。
 *
 * Coding 前台不碰后台任务模型，所以这里没有 brain 段；它只需要知道要不要挂合规提示与备案底栏。
 */
/** 与 @cpmo/protocol 的 ReleaseFiling 结构一致；刻意不在本文件 import 它——
 * 前端不对 protocol 做运行时依赖，结构型别够用；
 * 两边一致性由 apps/<app>/test/release-profile.test.ts 钉住。 */
export interface ReleaseFiling {
  readonly text: string;
  readonly href: string;
}

export interface CodingReleaseCompliance {
  readonly filings: readonly ReleaseFiling[];
  /** 顶部常驻提示：正文 + 跳转按钮的文字。 */
  readonly notice: {
    readonly body: string;
    readonly linkLabel: string;
  };
}

export interface CodingReleaseProfile {
  readonly id: string;
  /** null = 本发行不适用境内发行合规：备案底栏与顶栏提示一律不渲染。 */
  readonly compliance: CodingReleaseCompliance | null;
}

export const RELEASE_PROFILE: CodingReleaseProfile = {
  id: 'oss',
  compliance: null,
};
