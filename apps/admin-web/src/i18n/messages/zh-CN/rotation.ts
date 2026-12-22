/**
 * 「rotation」面文案（zh-CN 基准）：会话切换与记忆延续——会话舱轻提示 / 对话页遮罩与「第 N 段」标签 / 切换 toast /
 * 设置里记忆方案下拉的显示名 / 诊断「前后台交互」页的状态卡与手动触发 / 回放页「切换记录」卡。
 * 口径：一代 = 一条语音连接，用户视角始终是同一个会话，界面只说「第 N 段」「延续记忆」，不出现内部阶段名与字段名。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const rotation = {
  toast: {
    switched: (generation: number): string => `已延续记忆（第 ${generation} 段）`,
    failed: (reason: string): string => (reason !== '' ? `切换失败，请重新连接（${reason}）` : '切换失败，请重新连接'),
    /** 中途启用视频的切换（trigger=media）：说「切换到视频会话」；失败不说「请重新连接」——请求被拒时连接还好好的。 */
    mediaSwitched: (generation: number): string => `已切换到视频会话（第 ${generation} 段）：之前的对话整理成记忆带过来了`,
    mediaFailed: (reason: string): string => (reason !== '' ? `没能切换到视频会话（${reason}）` : '没能切换到视频会话'),
  },
  /** 会话舱一行轻提示与上下文用量条。 */
  dock: {
    compressing: '正在整理记忆…',
    ready: '记忆整理好了，等这句说完就接到新连接',
    compressingForVideo: '正在整理记忆，准备切换到视频会话…',
    readyForVideo: '记忆整理好了，等这句说完就切到视频会话',
    usage: (percent: number): string => `上下文已用 ${percent}%`,
    usageHint: '语音模型的上下文占用估算；接近上限时会自动把更早的对话整理成记忆并接到新连接，对话不中断',
  },
  /** 对话页活动流的局部遮罩文字。 */
  overlay: {
    cutting: '正在延续记忆…',
    cuttingToVideo: '正在切换到视频会话，记忆延续中…',
    forceWaiting: '正在整理记忆，请稍候…',
  },
  /** 对话页头部「第 N 段」标签。 */
  header: {
    generation: (generation: number): string => `第 ${generation} 段`,
    generationHint: (generation: number): string => `这个会话已延续到第 ${generation} 段：更早的对话整理成了记忆带过来，对话没有中断`,
  },
  /** 记忆方案显示名（设置页下拉 enumLabels 与切换记录共用）。 */
  strategy: {
    text: '整理成文本记忆',
    recent: '只带最近原话',
  },
  /** 触发来源显示名。 */
  trigger: {
    ratio: '到达阈值',
    force: '强制切换',
    manual: '手动触发',
    media: '中途启用视频',
  },
  /** 阶段显示名（诊断状态卡）。 */
  phase: {
    idle: '正常对话',
    armed: '准备整理记忆',
    compressing: '整理记忆中',
    ready: '等待停顿切换',
    cutting: '正在切换',
    switched: '已切换',
    failed: '切换失败',
  },
  /** 诊断「前后台交互」页：状态卡 + 「立即压缩并切换」。 */
  diag: {
    title: '记忆延续',
    refreshHint: '每 3 秒刷新',
    trigger: '立即压缩并切换',
    /** 作用于当前会话，点了先确认。 */
    triggerConfirmTitle: '立即压缩并切换当前会话？',
    triggerConfirm: '会把当前会话更早的对话整理成记忆，在下一个停顿接到新连接（切换瞬间约 1–3 秒）。',
    triggerConfirmOk: '压缩并切换',
    accepted: '已开始整理记忆，会在下一个停顿接到新连接',
    rejected: (reason: string): string => `暂时不能切换：${reason}`,
    requestFailed: (reason: string): string => `切换请求没有发出去：${reason}`,
    unavailable: '记忆延续功能未就绪',
    /** 路径 = 设置 › 对话 › 会话切换与记忆（rotation 并在「对话」组；settings-breadcrumbs 测试钉住）；openSwitch 直达开关。 */
    disabled: '未开启（在「设置 › 对话 › 会话切换与记忆」里打开）',
    openSwitch: '去打开',
    noSession: '当前没有进行中的会话',
    phase: '阶段',
    generation: '当前段',
    generationValue: (generation: number): string => `第 ${generation} 段`,
    ratio: '上下文占用',
    elapsed: '本段时长',
    strategy: '记忆方案',
    lastSwitch: '上次切换',
    never: '还没切换过',
  },
  /** 回放页右栏「切换记录」卡。 */
  replay: {
    title: '切换记录',
    count: (n: number): string => `${n} 次`,
    empty: '这次会话没有切换过连接',
    unavailable: '记忆延续功能未就绪，读不到切换记录',
    item: (from: number, to: number): string => `第 ${from} → ${to} 段`,
    outcome: {
      switched: '已切换',
      failed: '失败',
    },
    latency: (seconds: string): string => `用时 ${seconds} 秒`,
    memoryChars: (n: number): string => `记忆 ${n} 字`,
    deltaChars: (n: number): string => `原话 ${n} 字`,
    model: (name: string): string => `模型 ${name}`,
    transcriptMissing: '切换时没有拿到用户原话（语音转写未开启），记忆只靠助手口播与后台结论',
    error: (reason: string): string => `失败原因：${reason}`,
    sections: {
      memory: '记忆全文',
      delta: '最近原文',
      tasks: '后台任务段',
    },
    sectionEmpty: '（无）',
    expand: '展开全文',
    collapse: '收起',
    showDetail: '查看内容',
    hideDetail: '收起内容',
  },
};
