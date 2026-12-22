/**
 * 发行口径（admin-web 唯一一份）—— 公开版。
 *
 * 前端约定不对 @cpmo/protocol 做运行时依赖（protocol 出的是 CJS，vite 不转换），所以共有字段在此镜像
 * `packages/protocol/src/release-profile.ts`，并额外带上本界面要展示的合规文案（公开版为 null，没有）。
 * 两边一致由 `apps/admin-web/test/release-profile.test.ts` 钉住。
 */
/** 与 @cpmo/protocol 的 ReleaseFiling 结构一致；刻意不在本文件 import 它——
 * 前端不对 protocol 做运行时依赖，结构型别够用；
 * 两边一致性由 apps/<app>/test/release-profile.test.ts 钉住。 */
export interface ReleaseFiling {
  readonly text: string;
  readonly href: string;
}

/** 一条「开箱推荐用哪个模型」：显示名 + 模型名（请求 body 里的 model 字段）。与 protocol 的 ReleaseModelPick 同构，同样刻意不 import。 */
export interface ReleaseModelPick {
  /** 展示名，如 `GPT 6.3 Astra`。 */
  readonly label: string;
  /** 模型名（请求 body 里的 model 字段），如 `gpt-6.3-astra`。 */
  readonly model: string;
}

/** 境内发行合规在本界面的全部内容：备案编号 + 要展示的文案。公开版不适用。 */
export interface AdminReleaseCompliance {
  readonly filings: readonly ReleaseFiling[];
  /** 顶部常驻提示：正文 + 跳转按钮的文字。 */
  readonly notice: {
    readonly body: string;
    readonly linkLabel: string;
  };
  /** 关于页「法律与合规」区：模型责任提示一句 + 两份文档全文（Markdown）。 */
  readonly modelServiceNotice: string;
  readonly termsOfUse: string;
  readonly privacyNotice: string;
}

export interface AdminReleaseProfile {
  readonly id: string;
  readonly brain: {
    readonly endpoint: string;
    readonly model: string;
  };
  /** 指令操作模式（cua）的独立模型开箱默认——与后台任务模型分开设置。 */
  readonly cua: {
    readonly endpoint: string;
    readonly model: string;
    /**
     * 本发行推荐给指令操作模式的模型清单（按推荐顺序，与 protocol 侧 `RELEASE_PROFILE.cua.recommended` 逐条相同）。
     * 配置注册表文案覆盖层（`src/i18n/config/en.ts`）按它拼「推荐哪些模型」那一句，覆盖层里不写模型名。
     */
    readonly recommended: readonly ReleaseModelPick[];
  };
  /** null = 本发行不适用境内发行合规：备案底栏、顶栏提示、法律与合规区一律不渲染。 */
  readonly compliance: AdminReleaseCompliance | null;
}

export const RELEASE_PROFILE: AdminReleaseProfile = {
  id: 'oss',
  brain: { endpoint: 'https://api.openai.com/v1', model: 'gpt-6.3-astra' },
  cua: {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-6.3-astra',
    recommended: [{ label: 'GPT 6.3 Astra', model: 'gpt-6.3-astra' }],
  },
  compliance: null,
};
