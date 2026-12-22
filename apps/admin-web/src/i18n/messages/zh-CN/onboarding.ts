/**
 * 「onboarding」面文案（zh-CN 基准）：安装后引导向导（外壳 / 步骤栏 / 各步骤 / 配置步骤容器）。
 * 键名按 组件.用途 命名；带参数的写函数。步骤定义本体（key / namespace / only / precheckKey）仍是 steps.ts 的纯数据，
 * 这里只放它的标题 / 副标题 / 说明。
 */
export const onboarding = {
  /** 外壳：覆盖层 aria-label 与步骤栏副标题、卡下步数计数。 */
  shell: {
    title: '安装后引导',
    /** `第 2 步 / 共 6 步`。 */
    progress: (index: number, total: number): string => `第 ${index} 步 / 共 ${total} 步`,
  },
  /** 步骤栏标题 / 一句话副标题 / 内容卡顶部说明（说明页 welcome / finish 没有 intro）。 */
  steps: {
    welcome: { title: '欢迎', brief: '大约 3 分钟' },
    /** 接入模型（分岔步）：装了账户提供方且可用时才出现。 */
    models: {
      title: '接入模型',
      brief: '必需 · 登录或自己配置',
      intro: '语音会话要一个前台语音模型，「交给后台」的任务要一个后台任务模型。选一种方式把它们接上：',
    },
    voice: {
      title: '语音模型（MiniCPM-o 5.5）',
      brief: '必需 · 语音会话的对话模型',
      intro:
        '语音会话靠它听你说话、开口回答，没有它就无法开始说话。填上语音模型服务的地址，需要鉴权时再填 Token。' +
        '默认会用语音回答，所以还要指定一段参考音频（TTS Prompt 音频）。协议和参考音频拿不准的话，可以用下方「拉取原生配方」自动带出。',
    },
    brain: {
      title: '任务模型',
      brief: '必需 · 后台推理与工具调用',
      intro: '「交给后台」的任务由它推理、调用工具并给出结论：填一个 OpenAI-compatible 端点、模型名与 API Key。',
    },
    asr: {
      title: '语音转写（ASR）',
      brief: '推荐 · 默认开启，会话记录可搜索',
      intro: '默认开启本机转写：把你说的话转成文字，会话记录才有文字可搜、可回看。首次使用会在后台自动下载约 228MB 模型（内存 ≤8GB 的机器约 78MB），音频不出本机；不想要可以在这里关掉。',
    },
    embedding: {
      title: 'Embedding 记忆检索',
      brief: '可选 · 长期记忆按语义召回',
      intro: '长期记忆按语义召回靠它。默认在本机算，文本不出本机；模型约 129MB，不会自动下载，要在下方模型卡里点一下「下载」。跳过也能用，只是记忆检索退回关键词全文匹配。',
    },
    preferences: {
      title: '偏好',
      brief: '可选 · 唤醒词与权限档位',
      intro: '唤醒词配合桌宠的「喊名字开始对话」（在「设置 › 桌宠」打开，默认关）；权限档位决定后台做事前问不问你。以后都能在设置页改。',
    },
    appearance: {
      title: '外观与配色',
      brief: '可选 · 液态玻璃与配色',
      intro: '挑一种界面风格和配色，点选即生效：界面会刷新一下，仍停在这一步。以后在「设置 › 外观」随时能改；关闭液态玻璃（选「标准」）可以降低 GPU 与电量占用。',
    },
    finish: { title: '完成', brief: '看看现在的就绪情况' },
  },
  /** 欢迎页。 */
  welcome: {
    title: '欢迎使用 CPM-o Desktop',
    /** 从设置页重跑（?restart=1）时的标题。 */
    titleRestart: '重新走一遍配置',
    lead: '开始之前先配四件事：',
    leadRestart: '接下来按顺序核对四件事：',
    body: '语音模型、任务模型、语音转写、记忆检索。大约 3 分钟，其中前两项是必需的；每一步都可以跳过，以后在「设置 › 关于与更新 › 重新运行安装引导」随时能再跑一遍。',
    essentials: {
      voice: { title: '语音模型', note: '语音会话的对话模型（必需）' },
      brain: { title: '任务模型', note: '后台推理与工具调用（必需）' },
      asr: { title: '语音转写', note: '会话记录可搜索（默认开启，音频不出本机）' },
      embedding: { title: '记忆检索', note: 'Embedding 语义召回（可选）' },
    },
    start: '开始配置',
  },
  /** 配置步骤通用容器（加载失败 / 配置文件只读提示 / 测试连接结果）。 */
  config: {
    /** `配置加载失败：o5-adapter`。 */
    loadFailed: (namespace: string): string => `配置加载失败：${namespace}`,
    /** 字段由配置文件提供但服务端没给文件名时的代称。 */
    fileFallbackName: '配置文件',
    /** `以下 2 项由配置文件提供，这里只读`。 */
    fileProvided: (count: number): string => `以下 ${count} 项由配置文件提供，这里只读`,
    /** 只读提示正文前半：`模型端点、Token：要改请编辑`（后面接文件名代码块）。 */
    fileProvidedEdit: (labels: string[]): string => `${labels.join('、')}：要改请编辑`,
    /** 只读提示正文后半（接在文件名代码块之后）。 */
    fileProvidedRestart: '后重启应用。',
    /** `连通（120 ms）`。 */
    reachable: (latencyMs: number): string => `连通（${latencyMs} ms）`,
    unreachable: '不通',
    checkFailed: '检测请求失败',
  },
  /** 偏好步 · 权限档位卡（档位本身的文案在 common.permissionTiers）。 */
  permission: {
    title: '权限档位',
    hint: '后台做事前问不问你；选中即保存，下一次工具轮按新档位问',
  },
  /** 偏好步 · 唤醒词表单标题行。 */
  preferences: {
    kwsTitle: '唤醒词',
    kwsHint: '在「设置 › 桌宠」打开「喊名字开始对话」后（默认关），喊这里的唤醒词就开始说话；关掉则不跑唤醒词 worker',
  },
  /** 语音模型步 · 表单下方的部署自报配方区。 */
  voice: {
    recipeTitle: '自动带出配置（可选）',
    recipeHint: '语音模型服务如果能提供自己的推荐配置（参考音频、提示词分段等），可以一键拉取：先预览，你确认后才写入。拉取前请先保存上面的模型端点。',
  },
  /** 外观步：保存失败时追加的一句（原因本身走 settings.appearance.saveFailed / notApplied）。 */
  appearance: {
    continueHint: '不影响继续：可以直接进入下一步，以后在「设置 › 外观」再调整。',
  },
  /** 完成页。 */
  finish: {
    titleReady: '配置完成',
    titlePending: '先看看还差什么',
    checklistTitle: '现在的就绪情况',
    /** 入口是真实路径（settings-breadcrumbs 测试钉住）：清单在模型与端点顶部，重跑引导在清单头。 */
    note: '每一行都能点进对应的设置项；这份清单以后在「设置 › 模型与端点」顶部也能看到，想再走一遍就点「设置 › 模型与端点 › 运行引导」。',
    start: '开始使用',
    settings: '去设置页',
  },
};
