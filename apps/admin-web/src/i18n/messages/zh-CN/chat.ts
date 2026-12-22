/**
 * 「chat」面文案（zh-CN 基准）：对话页（pages/ChatPage：头部芯片 / 提示条 / 右栏）、底部语音栏（chat/VoiceBar）、
 * 后台任务卡（chat/TaskCard）、后台任务停止（taskStop：任务卡 / 工作台气泡 / 会话舱 / 任务页 / 任务详情页共用）、
 * 活动流话语气泡（transcript）、结束会话确认（chat/EndSessionModal）、视频小窗（chat/VideoWindow）。
 * 键名按 组件.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */
import type { HostOs, SystemSettingsOs } from '../../../desktop/platform';
import type { CameraTroubleKey } from '../../../utils/cameraMedia';
import type { MicTroubleKey } from '../../../utils/micMedia';
import { unitTimeline, voiceBar } from './chat-voicebar';

export const chat = {
  /** 对话页头部：标题兜底、记忆 / 档位芯片、右上按钮。 */
  header: {
    previousSessionEnded: '上一会话（已结束）',
    /** 跟随态（别的窗口 / 桌宠持有会话）：「新会话」禁用时的提示。 */
    newSessionHeldElsewhere: '会话正在桌宠中进行——同一时刻只有一个语音会话，请先在桌宠里结束它',
    defaultTitle: '对话',
    sharedMemory: '共同记忆',
    memorySpace: (namespace: string): string => `记忆空间 ${namespace}`,
    newSession: '新会话',
    more: '更多',
    /** 页头「⋯」更多菜单：这次会话的次要操作（没有会话时按钮不可用并说明）。 */
    menu: {
      detail: '查看会话详情',
      export: '导出会话',
      copyTraceId: '复制 Trace ID',
      traceIdCopied: '已复制 Trace ID',
      copyFailed: '复制失败——浏览器未授权剪贴板',
      noSession: '还没有会话',
    },
    expandAside: '展开右栏',
    collapseAside: '收起右栏',
    resizeAside: '拖拽调整右栏宽度',
  },
  /** 头部下方提示条。 */
  notice: {
    connectionErrorTitle: '连接出问题了',
    connectionErrorHint: (error: string): string => `请确认 admin-server 已启动、/ws/interaction 可达后到「新会话」重试。（${error}）`,
    replayHint: '下方为服务端账本重建的回放视图，点「新会话」开始新的',
    /** 跟随态横幅：会话在桌宠（别的窗口）中进行，这里实时镜像。 */
    followingPet: '会话在桌宠中进行 · 实时跟随',
    followingHint: '这里实时同步桌宠里的对话，只看不说；要发言请到桌宠',
  },
  /** 右栏（后台任务 / 画布 + 链路一行 + 底部一行）。 */
  aside: {
    tabTasks: '后台任务',
    tabCanvases: '画布',
    noTasks: '暂无后台任务——对话中让助手办点事，进度会出现在这里。',
    runningCount: (n: number): string => `${n} 个在跑`,
    idle: '后台空闲',
    allTasksHint: '全部任务在「任务」页',
    sessionInProgress: '会话进行中',
    endpointUnconfigured: '端点未配置',
    dismissNotice: '本次会话不再提示',
    dismissNoticeTitle: '本次会话不再提示（下次会话再出）',
  },
  /** 对话页右栏「画布」tab（components/canvas/CanvasDock）：只放本会话的画布实例；收藏的模板在「画布」页管理，这里只留入口。 */
  canvasDock: {
    empty: '后台做好的画布（图表 / 选择 / 自定义演示）会出现在这里；对模型说「用画布展示…」试试，常用的画布可以点 ★ 收藏成模板。',
    expand: '放大使用',
    expandAria: '放大画布',
    favorite: '收藏画布为模板（下次后台只填数据复现）',
    favoriteAria: '收藏画布',
    fromLibrary: '本就来自收藏模板',
    submitted: '已提交',
    more: (n: number): string => `本次会话还有 ${n} 张`,
    prevPage: '上一页',
    nextPage: '下一页',
    library: '收藏的模板在「画布」页',
    manage: '管理',
  },
  /** 底部语音栏 + 时间轴（文案在 chat-voicebar.ts）。 */
  voiceBar,
  /** unit 时间轴（文案在 chat-voicebar.ts）。 */
  unitTimeline,
  /** 右栏后台任务卡。 */
  taskCard: {
    status: {
      queued: '排队中',
      running: '处理中',
      cancelling: '正在停止…',
      done: '已完成',
      failed: '失败',
      cancelled: '已停止',
    },
    queuedShort: '排队',
    /** 步骤时间线里一行一步的类别名。 */
    step: {
      tool: '工具',
      control: '追加指令',
      think: '思考',
    },
    appended: '已追加给后台',
    sendFailed: (reason: string): string => `发送失败：${reason}`,
    processing: '后台正在处理',
    continuing: '继续中',
    handedBack: '交回语音模型 · 已口播',
    doneAfterEnd: '已完成 · 会话已结束，未口播',
    /** 追加输入框的占位例句：中性的补充要求，不带人名（任务卡与任务详情页共用）。 */
    appendPlaceholder: '追加一句给后台，比如“再补一份英文版”',
    appendAria: '追加给后台',
    /** 任务详情页：追加按钮文字 / 任务已结束时输入框的占位。 */
    appendSubmit: '追加给后台',
    appendClosed: '任务已结束，无法追加',
    viewTrace: '查看轨迹',
    expand: '展开任务详情',
    collapse: '收起任务详情',
  },
  /** 后台任务停止（右栏任务卡 / 工作台气泡 / 会话舱 / 任务页 / 任务详情页共用）。 */
  taskStop: {
    stop: '停止',
    stopTask: '停止后台任务',
    stopTaskAria: (id: string): string => `停止后台任务 ${id}`,
    confirmTitle: '停止该后台任务？',
    /** 与服务端实际回填一致：最新一条前台管道收到“后台任务已取消。”（其余管道静默闭合）。 */
    confirmDetail: '中断后台推理与工具执行，并告诉语音模型“后台任务已取消。”',
    /** 会话已结束时的说明（不再口播，没有可告知的语音连接）。 */
    confirmDetailEnded: '中断后台推理与工具执行。会话已结束，不会再口播。',
    requested: '正在停止后台任务…',
    /** 停止接口回 404：任务已终态或不在台账里——不是「停止失败」。 */
    alreadyEnded: '任务已结束',
    failed: (reason: string): string => `停止失败：${reason}`,
    /** cancelling 状态：已决定停止、在等后台推理与进程退出（按钮禁用）。 */
    cancelling: '正在停止…',
    /** 进入 cancelling 超过 10 秒仍未落终态时的附注。 */
    cancellingSlow: '后台进程可能仍在退出',
    frontDetached: '前台已不再等待此结果',
    /** 停止原因副文案（键 = @cpmo/protocol CANCEL_REASONS）。 */
    reasons: {
      user_stop: '用户停止',
      voice: '口头取消',
      session_end: '会话结束',
      model_abort: '前台已放弃',
      timeout: '超时',
      restart: '重启中断',
    },
  },
  /** 子任务（后台任务用 run_subtask 派出、由后台模型自己完成；任务页折叠在父任务下，任务详情页列出 / 指回父任务）。 */
  subtasks: {
    tag: '子任务',
    parent: '所属父任务',
    title: '子任务',
    hint: '后台派出、由后台模型自己完成的子目标',
    count: (done: number, total: number): string => `子任务 ${done}/${total}`,
    expand: (total: number): string => `展开 ${total} 个子任务`,
    collapse: '收起子任务',
    parentMissing: '父任务不在当前台账里',
    /** 面板标题旁的实时在跑计数（并发 fan-out 时一眼看到几个子智能体在跑；0 时不出）。 */
    live: (running: number): string => `${running} 在跑`,
    /** 进行中但还没有结构化进度时的占位（与任务行一致）。 */
    awaitingProgress: '等待首条进度…',
    /** 单停一个子任务的确认（强调只停这一个，父任务与兄弟子任务继续）。 */
    stopConfirmTitle: '停止这个子任务？',
    stopConfirmDetail: '只停这一个子任务，父任务和其他子任务继续跑。',
    stopAria: (goal: string): string => `停止子任务：${goal}`,
  },
  /**
   * 子智能体运行（后台任务用 run_agent 派出的三方 CLI：Claude Code / Codex / …；components/agent-runs）：
   * 对话页任务卡的子行、任务详情页「子智能体」区块、任务列表徽标共用。与「子任务」（run_subtask，cyan）是两回事，文案与颜色（紫）必须分开。
   */
  agentRuns: {
    title: '子智能体',
    hint: '后台用 run_agent 派出的三方 CLI',
    /** 子行抬头：`Claude Code 子智能体`。 */
    row: (label: string): string => `${label} 子智能体`,
    delegatedRound: (n: number): string => `第 ${n} 轮委派`,
    delegatedBy: (task: string): string => `由「${task}」委派`,
    /** 七态（键 = @cpmo/protocol AgentRunStatus）。 */
    status: {
      queued: '排队中',
      running: '运行中',
      succeeded: '已完成',
      failed: '失败',
      cancelled: '已停止',
      timeout: '超时',
      interrupted: '意外中断',
    },
    queueAhead: (n: number): string => `排队：前面 ${n} 个`,
    toolCalls: (n: number): string => `${n} 次工具调用`,
    toolErrors: (n: number): string => `${n} 次失败`,
    current: (tool: string): string => `正在 ${tool}`,
    waiting: {
      question: (q: string): string => `等你回答：${q}`,
      approval: (t: string): string => `等你批准：${t}`,
    },
    count: (done: number, total: number): string => `${done}/${total} 已结束`,
    runningBadge: (n: number, total: number): string => `子智能体 ${n} 在跑 / ${total}`,
    expand: '展开进度',
    collapse: '收起进度',
    open: '查看运行',
    noProgress: '还没有进度',
    stop: '停止该子智能体',
    stopConfirm: '只停这一个子智能体，所属后台任务继续。',
    stopped: '已发出停止',
    stopFailed: (r: string): string => `停止失败：${r}`,
    otherInstance: '在另一个 CPM-o Desktop 实例里运行，这里停不了',
    legacy: '旧版记录',
    resumeHint: '可用 run_agent 的 resume_session_id 续接',
    fields: {
      profile: '档位',
      mode: '模式',
      policy: '权限策略',
      workdir: '工作目录',
      session: 'CLI 会话',
      log: '运行日志',
      usage: '用量',
      cancelBy: '停止方',
      timeline: '进度',
      result: '结果',
      task: '任务正文',
    },
  },
  /** 会话活动流的话语气泡。 */
  transcript: {
    interrupted: '已打断',
    interruptedHint: '这段口播被打断了，后面的内容没有播出',
  },
  /** 结束会话确认弹窗。 */
  endSession: {
    title: '结束这次会话？',
    okContinue: '让后台做完，结束会话',
    okStop: '停止后台任务并结束',
    okPlain: '结束会话',
    body: '语音会话会立刻断开，录音和对话都会保留。',
    /** 三段拼成一句，中段加粗：`还有 ` + `3 个后台任务` + ` 在跑：a；b。`。 */
    stillRunningPrefix: '还有 ',
    runningTasks: (n: number): string => `${n} 个后台任务`,
    stillRunningSuffix: (list: string): string => ` 在跑：${list}。`,
    /** 任务摘要列表的分隔符。 */
    listSeparator: '；',
    continueTitle: '让后台做完',
    continueDetail: '任务继续在后台跑，做完的结果放进「成果」和「任务」；下次会话开口前它会提醒你一句，但不会再口播。',
    stopTitle: '停止后台任务',
    stopDetail: '立刻中断推理和工具执行；已经做完的步骤留在轨迹里可查。',
  },
  /** 视频小窗。 */
  videoWindow: {
    region: '视频小窗，可拖动',
    audioOnly: '纯音频会话 · 画面不送入',
    holding: '视频槽保持 · 黑帧',
    sending: '送入模型 · 1 fps',
    notCapturing: '未采集',
    camera: '摄像头',
    screenShare: '屏幕共享',
    screenWithCamera: '屏幕 + 摄像头',
    /** 纯音频会话中途启用视频：经会话切换换一代带画面的连接（不是重连），进行中显示 switching。 */
    switchToVideo: '切换到视频会话',
    switching: '正在切换到视频会话…',
    switchHint: '同一个会话换一条带画面的连接：之前的对话整理成记忆带过去，后台任务不中断，切换时约有几秒停顿',
    /** 会话舱面板里的纯音频提示（比小窗角标多半句）。 */
    audioOnlyPanel: '纯音频会话 · 画面不送入模型',
    mirrorCamera: '左右翻转',
    mirrorCameraOn: '摄像头已镜像（点击恢复）',
    mirrorCameraOff: '摄像头未镜像（点击镜像）',
    switchToCamera: '切到摄像头',
    switchToScreen: '切到屏幕共享',
    switchToScreenWithCamera: '切到屏幕 + 摄像头',
    screenWithCameraHint: '屏幕在左、摄像头在右侧窄栏，合成一帧送模型，图上标注「屏幕」「摄像头」；建议共享具体窗口，共享整个屏幕会把本窗口也拍进去',
    closeVideoHold: '关闭画面（送黑帧占住视频槽）',
    closeVideo: '关闭画面',
    dragHintRestore: '拖动移位 · 双击还原',
    dragHintEnlarge: '拖动移位 · 双击放大',
    resizeAria: '拖拽调整小窗大小',
    resizeTitle: '拖拽调整大小 · 双击恢复默认',
  },
  /** 放大演示（视频 / 共享屏幕铺满对话区 + 右栏；左侧会话列表保留）。 */
  videoPresent: {
    region: '放大演示画面',
    enter: '放大演示',
    enterHint: '铺满对话区与右栏演示，左侧会话列表保留',
    /** 桌面客户端走原生全屏（macOS 上独占一个 Space；Windows / Linux 是普通全屏窗口，所以文案不提「独占桌面」），界面壳全收起来，与上面那条二选一。 */
    enterHintFullscreen: '整窗进入全屏演示：只留画面，Esc 退出',
    exit: '退出演示',
    exitHint: '退出放大演示（Esc）',
    toolbar: '演示控制',
  },
  /** 授权卡 / 提问卡（components/prompts/PromptCard；会话舱上方浮卡、对话右栏任务卡、任务页内嵌同款）。 */
  /** 视频来源提示（store 弹的 toast：屏幕+摄像头退化 / 摄像头打不开）。 */
  videoToast: {
    screenEndedCameraOnly: '屏幕共享已停止，继续只送摄像头画面',
    cameraEndedScreenOnly: '摄像头断开了，继续只送屏幕画面',
    cameraFailedScreenOnly: (reason: string): string => `打不开摄像头：${reason}；先只共享屏幕`,
  },
  /**
   * 摄像头打不开时的常驻指路（components/camera/CameraTroubleNotice）：store 把 getUserMedia 的失败归类成
   * 机器码（utils/cameraMedia.CameraOpenErrorCode）存进 state，这里按码取文案——
   * title / body / reason 三张表的键 = 机器码去掉 `camera-` 前缀，全覆盖由 satisfies 强制。
   */
  cameraTrouble: {
    /** 通知标题（一句话说清是哪种打不开）。 */
    title: {
      denied: '摄像头权限被拒绝',
      missing: '没找到摄像头',
      busy: '摄像头被别的程序占着',
      constraint: '选中的摄像头不在了',
      failed: '摄像头打不开',
    } satisfies Record<CameraTroubleKey, string>,
    /** 正文：这就是「下一步怎么办」，每种各不相同（别都指向系统设置）。 */
    body: {
      denied: '系统或浏览器没有放行摄像头。拒绝过一次之后系统不会再弹窗，要自己去设置里打开；打开后回来再点一次摄像头按钮。',
      missing: '这台机器上没有可用的摄像头。插一个 USB 摄像头、或把带摄像头的外接显示器接好，再点一次摄像头按钮。',
      busy: '摄像头已被另一个程序独占（会议、相机、直播录屏软件都会）。关掉那个程序后再点一次摄像头按钮。',
      constraint: '之前选的那个摄像头已经断开或被系统收回。在摄像头按钮旁的下拉里改选一个还在的摄像头。',
      failed: '系统没能启动摄像头。拔插一次设备、或退出可能占用摄像头的程序后重试；还不行就换一个摄像头。',
    } satisfies Record<CameraTroubleKey, string>,
    /** 权限被拒时「去哪儿开」：桌面客户端按它所在系统，浏览器里是页面权限。 */
    where: {
      mac: '系统设置 › 隐私与安全性 › 摄像头 → 允许本应用',
      windows: '设置 › 隐私和安全性 › 相机 → 允许应用访问你的相机',
      linux: '到系统的隐私 / 权限设置里允许本应用使用摄像头（各桌面环境位置不同）',
      browser: '点地址栏右侧的权限图标 → 摄像头 → 允许，然后刷新页面',
    } satisfies Record<HostOs | 'browser', string>,
    /** 「打开设置」按钮（只有能一键打开的系统才出；按系统各自的叫法）。 */
    openSettings: {
      mac: '打开摄像头权限设置',
      windows: '打开相机权限设置',
    } satisfies Record<SystemSettingsOs, string>,
    /** 上面那个按钮没打开成（机器码经 desktopActionReason 翻成一句原因）。 */
    openFailed: (reason: string): string => `没能打开摄像头权限设置：${reason}`,
    /** 嵌进别的句子里的短原因（屏幕+摄像头退化提示 videoToast.cameraFailedScreenOnly 的参数）。 */
    reason: {
      denied: '没有摄像头权限',
      missing: '没找到摄像头',
      busy: '被别的程序占着',
      constraint: '选中的设备不在了',
      failed: '系统没能启动它',
    } satisfies Record<CameraTroubleKey, string>,
  },
  /**
   * 麦克风打不开时的常驻指路（components/microphone/MicTroubleNotice）：store 把 getUserMedia 的失败归类成
   * 机器码（utils/micMedia.MicOpenErrorCode）存进 state，这里按码取文案——
   * title / body / reason 三张表的键 = 机器码去掉 `mic-` 前缀，全覆盖由 satisfies 强制。
   */
  micTrouble: {
    /** 通知标题（一句话说清是哪种打不开）。 */
    title: {
      denied: '麦克风权限被拒绝',
      missing: '没找到麦克风',
      busy: '麦克风被别的程序占着',
      failed: '麦克风打不开',
    } satisfies Record<MicTroubleKey, string>,
    /** 正文：这就是「下一步怎么办」，每种各不相同（别都指向系统设置）。 */
    body: {
      denied: '系统或浏览器没有放行麦克风。拒绝过一次之后系统不会再弹窗，要自己去设置里打开；打开后回来重新开始会话。',
      missing: '这台机器上没有可用的麦克风。接一个麦克风或带麦克风的耳机，再重新开始会话。',
      busy: '麦克风已被另一个程序独占（会议、录音、直播软件都会）。关掉那个程序后再重新开始会话。',
      failed: '系统没能启动麦克风。拔插一次设备、或退出可能占用麦克风的程序后重试；还不行就换一个麦克风。',
    } satisfies Record<MicTroubleKey, string>,
    /** 权限被拒时「去哪儿开」：桌面客户端按它所在系统，浏览器里是页面权限。 */
    where: {
      mac: '系统设置 › 隐私与安全性 › 麦克风 → 允许本应用',
      windows: '设置 › 隐私和安全性 › 麦克风 → 允许应用访问你的麦克风',
      linux: '到系统的隐私 / 权限设置里允许本应用使用麦克风（各桌面环境位置不同）',
      browser: '点地址栏右侧的权限图标 → 麦克风 → 允许，然后刷新页面',
    } satisfies Record<HostOs | 'browser', string>,
    /** 「打开设置」按钮（只有能一键打开的系统才出；按系统各自的叫法）。 */
    openSettings: {
      mac: '打开麦克风权限设置',
      windows: '打开麦克风权限设置',
    } satisfies Record<SystemSettingsOs, string>,
    /** 上面那个按钮没打开成（机器码经 desktopActionReason 翻成一句原因）。 */
    openFailed: (reason: string): string => `没能打开麦克风权限设置：${reason}`,
    /** 会话启动时打不开麦克风的一行报错（词表里取，不甩英文 DOMException；完整指路在 MicTroubleNotice）。 */
    connectFailed: (reason: string): string => `打不开麦克风：${reason}。到设置里允许后重新开始会话`,
    /** 嵌进别的句子里的短原因。 */
    reason: {
      denied: '没有麦克风权限',
      missing: '没找到麦克风',
      busy: '被别的程序占着',
      failed: '系统没能启动它',
    } satisfies Record<MicTroubleKey, string>,
  },
  promptCard: {
    authorizeTitle: '后台请求授权',
    questionTitle: '后台想问你一下',
    countdown: (seconds: number): string => `还剩 ${seconds} s`,
    authorizeTimeout: '超时按拒绝',
    questionTimeout: '不答按默认，缺的会请你补',
    authorizeHint: '请在卡片上选',
    allowOnce: '允许一次',
    allowSession: '本会话都允许',
    deny: '拒绝',
    multiple: '可多选',
    single: '单选',
    answerHint: '在这里选，或在语音里直接说出答案',
    freeTextPlaceholder: '或者自己写一句',
    submit: '发给后台',
    defer: '让它自己定',
    next: (preview: string): string => `下一个：${preview} · 处理完这张再出`,
  },
};
