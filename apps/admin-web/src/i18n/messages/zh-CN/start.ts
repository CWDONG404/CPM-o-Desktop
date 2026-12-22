/**
 * 「start」面文案（zh-CN 基准）：开始页（pages/StartPage）——问候、上次聊到、麦克风按钮与「本次会话」摘要行、
 * 会话选项面板（通道按钮、视频来源 / 记忆空间 / 权限选项、本次会话请求小字）、「后台还在跑」一块（「最近」已去掉：左侧栏就是完整列表）。
 * 权限档位词在 common.permissionTiers；必需项没就绪的一行提示复用 setup.summary.blocked（回声提示只在「音频设备」按钮与面板里，文案在 audio.echo）。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */
export const start = {
  /** 按时段的问候（句号在内）。 */
  greeting: {
    night: '夜深了。',
    morning: '早上好。',
    afternoon: '下午好。',
    evening: '晚上好。',
  },
  /** 问候下方一句：上次聊到 / 第一次见面 + 「看看它记得什么」链接。 */
  brief: {
    lastTime: (brief: string): string => `上次聊到：${brief}`,
    firstMeeting: '这是第一次见面。说点什么，它会慢慢记住你。',
    seeMemory: '看看它记得什么',
  },
  /**
   * 「让后台做完」的那一句提醒：会话结束后才在后台做完 / 没做成的任务，开始页问候下方与下一个会话的对话页顶部
   * 各出一行（只在界面上，不口播）。整句 = lead + list：
   * `上次会话结束后，后台做完了 2 个任务，1 个没做成` + `：订会议室；查航班 等 1 个。`
   */
  backgroundRecap: {
    /**
     * 句子开头；done / failed 至少一个大于 0（failed=0 只说做完，done=0 只说没做成）。
     * afterSession=false：还没有结束过的会话（只有定时任务做完了）——不说「上次会话结束后」。
     */
    lead: (done: number, failed: number, afterSession = true): string => {
      const since = afterSession ? '上次会话结束后，' : '';
      return done > 0 && failed > 0
        ? `${since}后台做完了 ${done} 个任务，${failed} 个没做成`
        : done > 0
          ? `${since}后台做完了 ${done} 个任务`
          : `${since}后台有 ${failed} 个任务没做成`;
    },
    /** 冒号 + 任务摘要（最多 3 条，已截断）+ 句号；more = 没列出的条数。 */
    list: (items: string[], more: number): string => `：${items.join('；')}${more > 0 ? ` 等 ${more} 个` : ''}。`,
    view: '去看看',
    /** × 按钮的可访问名与悬停说明。 */
    dismiss: '不再提醒',
  },
  /**
   * 开始按钮（startTalking 是按钮的可访问名；液态玻璃档的胶囊上直接显示 startTalking / connecting，
   * 胶囊至少 196px 宽，文案长的语言按内容加宽，不截断）。connecting 也顶替连接中的摘要行；sharedMemory 是摘要行里记忆空间那段。
   */
  mic: {
    startTalking: '开始说话',
    connecting: '正在连接…',
    sharedMemory: '共同记忆',
  },
  /**
   * 开始按钮右侧「音频设备」后面的桌宠开关（圆形图标按钮，只在桌面客户端里出现；components/start/StartPetToggle）：
   * 点一下开 / 关桌宠（写 pet.enabled，与 设置 › 桌宠「显示桌宠」同一项；暂时隐藏中点它 = 显示出来）。
   * label = 按钮的可访问名（开 / 关由 aria-pressed 表达）；tooltip = 可点时的悬停说明；state = 被配置文件锁住时悬停说明的第一行
   * （第二行是配置表单的锁定说明）；toggleFailed = 写入失败的提示。
   */
  pet: {
    label: '桌宠',
    tooltip: {
      on: '桌宠：已开启，点击关闭',
      off: '桌宠：已关闭，点击开启',
      hidden: '桌宠：暂时隐藏中，点击显示',
    },
    state: {
      on: '桌宠：已开启',
      off: '桌宠：已关闭',
      hidden: '桌宠：暂时隐藏中',
    },
    toggleFailed: (reason: string): string => `没能切换桌宠：${reason}`,
  },
  /** 开始按钮下方的一行摘要 + 末尾展开 / 收起「会话选项」面板的按钮。 */
  summary: {
    /** parts = `文本 + 语音 · 工具调用 · 共同记忆 · 放手档`（各段用 ` · ` 拼好传进来）。 */
    thisSession: (parts: string): string => `本次会话：${parts}`,
    showOptions: '会话选项',
    hideOptions: '收起选项',
  },
  /** 摘要行里「新会话归到哪个分组」的小下拉（用户建过分组才出现；选项 = 默认分组 + 自建分组）。 */
  group: {
    /** 下拉的可访问名。 */
    label: '新会话归到的分组',
    defaultGroup: '默认分组',
  },
  /** 通道按钮（摘要行用同一组词，以 ` + ` 拼接）。 */
  channels: {
    text: '文本',
    voice: '语音',
    video: '视频',
    toolCalls: '工具调用',
    tripleComingSoon: '文本+语音+视频 即将支持',
    /** 前台是 GPT-Live 时摘要里的语音通道：`语音（GPT-Live）`。 */
    voiceWith: (model: string): string => `语音（${model}）`,
    /** 前台是 GPT-Live 时视频胶囊置灰的悬停提示 / 工具调用胶囊的悬停说明。 */
    videoUnsupported: 'GPT-Live 不支持视频',
    toolCallsGptLive: 'GPT-Live 前台不直接调工具：查资料、执行操作时照常交给后台',
  },
  /** 「本次会话请求 mode=… · fc=…」一行（选项面板最下方的小号灰字，默认视图里没有）。 */
  request: {
    label: '本次会话请求',
    hint: '· 勾视频则 mode=video；关工具调用走普通双工，「交给后台」不可用',
    /** mode=… · fc=… 的悬停释义。 */
    tooltip: 'mode：本次会话的输入模态，audio = 只有语音，video = 语音 + 画面。fc：function calling，前台语音模型能不能调用工具（包括「交给后台」）。',
  },
  /** 选项面板：视频来源（勾了视频才出）/ 记忆空间 / 权限 / 两个勾选。 */
  options: {
    videoSource: '视频来源',
    camera: '摄像头',
    screenShare: '屏幕共享',
    screenWithCamera: '屏幕 + 摄像头',
    memorySpace: '记忆空间',
    sharedMemory: '共同记忆',
    /** 共同记忆里一条都还没有。 */
    sharedMemoryEmpty: '共同记忆 · 暂无',
    /** 确切条数：`共同记忆 · 12 条`。 */
    sharedMemoryWithCount: (n: number): string => `共同记忆 · ${n} 条`,
    /** 记忆接口只回最近 n 条、回满了，只知道至少这么多：`共同记忆 · 100+ 条`。 */
    sharedMemoryAtLeast: (n: number): string => `共同记忆 · ${n}+ 条`,
    /** `独立空间 · test`。 */
    separateSpace: (name: string): string => `独立空间 · ${name}`,
    newSpacePlaceholder: '新建独立空间名（如 test）',
    useIt: '用它',
    permission: '权限',
    /** 权限一行的「全局」小标（写的是全局配置 permission.tier，不只管本次会话）与它的悬停说明。 */
    permissionGlobal: '全局',
    permissionGlobalHint: '改这里等于改 设置 › 权限与安全，对所有会话和后台任务都生效',
    /** 提示词语种（存 localStorage；session.start.locale）。 */
    promptLanguage: '语种',
    /** `跟随界面语言（中文）`。 */
    promptLanguageAuto: (label: string): string => `跟随界面语言（${label}）`,
    /** 自定义语种的下拉项：`日本語 · ja-JP`。 */
    promptLanguageCustom: (label: string, tag: string): string => `${label} · ${tag}`,
    promptLanguageHint: '这次会话的系统提示词用哪种语言（各语种的提示词在 设置 › 系统提示词 里改）',
    muteOnConnect: '进入后先静音',
    shareFullText: '完整文字供后台任务使用',
  },
  /** 「后台还在跑」（有任务在跑才出现）。 */
  running: {
    title: '后台还在跑',
    count: (n: number): string => `${n} 个`,
    /** `14:05 发起 · 第 3 步`。 */
    startedAtStep: (clock: string, step: number): string => `${clock} 发起 · 第 ${step} 步`,
  },
};
