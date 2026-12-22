/**
 * 发行口径（release profile）—— 这棵树代表哪一个发行版：开箱默认的后台模型，以及要不要承担境内发行合规义务。
 *
 * 本文件是公开版的那一份：后台模型默认指向 OpenAI 官方地址，API Key 留空由你自己填；
 * 不承担境内发行合规义务（`compliance: null`），所以备案底栏、法律与合规区、内容来源标识一律不启用。
 *
 * 想换成别的服务商，改这里的 `brain` / `cua` 几行即可（也可以装好后在「设置 › 模型与端点」里改，那是运行期配置）；
 * `cua.recommended` 是设置页那两处「推荐哪些模型」文案的唯一取值来源，换模型时一并改它。
 *
 * 一条纪律：前端不对 @cpmo/protocol 做运行时依赖（protocol 出的是 CJS，vite 不转换），
 * 各自镜像一份 `apps/<app>/src/release-profile.ts`；共有字段由各前端的 release-profile 测试钉住与本文件一致。
 */

/** 备案编号一条：展示文本 + 官方查询入口。 */
export interface ReleaseFiling {
  readonly text: string;
  readonly href: string;
}

/**
 * 境内发行合规里机器可判的那部分。展示文案（使用条款、隐私说明、顶栏提示语）属于界面层，
 * 放在各前端自己的发行口径文件里，不进 protocol。
 */
export interface ReleaseCompliance {
  /** 备案编号，底栏逐条渲染。 */
  readonly filings: readonly ReleaseFiling[];
}

/**
 * 一条「开箱推荐用哪个模型」：显示名 + 模型名（请求 body 里的 model 字段）。
 *
 * 设置页「指令操作」那两个字段的说明文案按这份清单拼，代码里不写模型名——换服务商时改这里一处即可。
 */
export interface ReleaseModelPick {
  /** 展示名，如 `GPT 6.3 Astra`。 */
  readonly label: string;
  /** 模型名（请求 body 里的 model 字段），如 `gpt-6.3-astra`。 */
  readonly model: string;
}

export interface ReleaseProfile {
  /** 发行口径标识，只用于诊断与日志。取值开放，不做联合收窄。 */
  readonly id: string;
  /** 后台任务模型的开箱默认。API Key 不进发行口径——永远留空，由用户自己填。 */
  readonly brain: {
    readonly endpoint: string;
    readonly model: string;
  };
  /** 指令操作模式（cua）的独立模型开箱默认——与后台任务模型分开设置。API Key 不进发行口径。 */
  readonly cua: {
    readonly endpoint: string;
    readonly model: string;
    /**
     * 本发行推荐给指令操作模式的模型清单（按推荐顺序）。设置页两处 help 按它拼文案。
     * 空清单 = 不点名推荐谁，文案退化成「任何 OpenAI 兼容模型均可」。
     */
    readonly recommended: readonly ReleaseModelPick[];
  };
  /** null = 本发行不适用境内发行合规：合规入口一律不渲染，导出物也不写隐式来源标识。 */
  readonly compliance: ReleaseCompliance | null;
}

/** 本棵树的发行口径：公开版。 */
export const RELEASE_PROFILE: ReleaseProfile = {
  id: 'oss',
  brain: { endpoint: 'https://api.openai.com/v1', model: 'gpt-6.3-astra' },
  cua: {
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-6.3-astra',
    recommended: [{ label: 'GPT 6.3 Astra', model: 'gpt-6.3-astra' }],
  },
  compliance: null,
};

/**
 * 本发行要不要写隐式来源标识（会话 ZIP manifest 与 AI 消息、O5 文档、Wire JSON、助手录音的 RIFF aigl 块）。
 *
 * 注意这只决定**写不写标识**，不决定音频字节走不走 `data` 通路——后者在任何发行版下都保持原样。
 */
export function contentLabellingEnabled(): boolean {
  return RELEASE_PROFILE.compliance !== null;
}
