/**
 * 「chat」面文案（zh-CN 基准）：对话页（pages/ChatPage：头部芯片 / 提示条 / 右栏）、底部语音栏（chat/VoiceBar）、
 * 后台任务卡（chat/TaskCard）、后台任务停止（taskStop：任务卡 / 工作台气泡 / 会话舱 / 任务页 / 任务详情页共用）、
 * 活动流话语气泡（transcript）、结束会话确认（chat/EndSessionModal）、视频小窗（chat/VideoWindow）。
 * 键名按 组件.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */

import type { HostOs, SystemSettingsOs } from '../../../desktop/platform';
import type { CameraTroubleKey } from '../../../utils/cameraMedia';
import type { MicTroubleKey } from '../../../utils/micMedia';

export const chat = {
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
      constraint: '之前选的那个摄像头已经断开或被系统收回。在「画面」按钮的下拉里改选一个还在的摄像头。',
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
  /** 会话连接本身的报错（麦克风授权 / WebSocket 接入）与刷新拦截。 */
  connection: {
    micFailed: (reason: string): string => `打不开麦克风：${reason}。检查浏览器授权后重试`,
    socketFailed: '会话接入连接失败——确认 admin-server 已启动（默认端口 46300）后重试',
    leaveWarning: '刷新将结束当前会话',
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
