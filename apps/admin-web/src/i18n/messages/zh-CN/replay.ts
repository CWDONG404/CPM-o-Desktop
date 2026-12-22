/**
 * 「replay」面文案（zh-CN 基准）：会话回放页（头部 / 全程时间轴 / 对话 / 本会话后台任务与过程 / 这次表现 / 工具调用）。
 * 对话流里的气泡、芯片、思考等共用件文案在 activity 面。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const replay = {
  /** 加载失败时的页标题 / LoadError 主语。 */
  pageTitle: '会话',
  back: '返回',
  status: {
    live: '进行中的会话',
    ended: '已结束的会话',
    interrupted: '已中断的会话',
  },
  /** 已中断标签的悬停说明。 */
  interruptedHint: '这条会话没有正常收尾（服务重启或连接中断）：结束时间按最后一次活动算，后面不会再有新内容',
  /** 已归档会话标题旁的小标签与悬停说明。 */
  archivedTag: '已归档',
  archivedHint: '已归档：侧栏会话列表里不显示，在「已归档」里能找到；取消归档就回到列表',
  summary: {
    units: (n: number): string => `${n} 拍`,
    tasks: (n: number): string => `${n} 个后台任务`,
    stillRunning: (n: number): string => `（${n} 个还在跑）`,
  },
  actions: {
    pin: '保留',
    pinned: '已保留',
    /** 已保留时「⋯」菜单里换成「取消保留」。 */
    unpin: '取消保留',
    /** 「⋯」菜单里保留 / 归档两项各带的一句说明（与侧栏行菜单同口径）。 */
    pinDesc: '不会被自动清理（录音、通信记录、任务记录）',
    unpinDesc: '恢复自动清理（录音、通信记录、任务记录）',
    pinnedToast: '已保留：不再被自动清理',
    unpinnedToast: '已取消保留',
    continueSession: '继续对话',
    export: '导出',
    archive: '归档',
    unarchive: '取消归档',
    archiveDesc: '从列表收起，随时可恢复，不影响自动清理',
    unarchiveDesc: '回到侧栏的会话列表',
    archivedToast: '已归档：会话列表里不再显示，可在「已归档」里找到',
    unarchivedToast: '已取消归档：回到会话列表',
    archiveFailed: (error: string): string => `归档失败：${error}`,
    unarchiveFailed: (error: string): string => `取消归档失败：${error}`,
    /** 会话进行中时归档 / 删除不可用的悬停说明。 */
    busyHint: '会话还在进行，结束后才能归档或删除',
    /** 「⋯」更多按钮的可访问名。 */
    more: '更多操作',
    delete: '删除会话',
    deleteConfirmTitle: '删除这条会话？',
    deleteConfirmBody: '会话记录、录音与这次会话的后台任务都会删除，记忆和收藏的画布保留，不可恢复。',
    deleteOk: '删除',
    deletedToast: '已删除会话',
    deleteFailed: (error: string): string => `删除失败：${error}`,
  },
  timeline: {
    /** 时间轴卡抬头「N 拍」后面的一句（N 拍本身用 summary.units，带「拍」的释义）。 */
    cellHint: '每格一拍 · 点格定位到对话',
    single: '单行',
    tracks: '五轨',
    laneOnly: '（台账已清理，仅泳道）',
    empty: '这次会话没有留下 unit 记录。',
    interrupt: '打断',
    /** 泳道图例（think 泳道的真实含义是「后台任务在跑」，不是模型的思考）。 */
    lanes: {
      listen: '聆听',
      speak: '说话',
      tool_call: '工具调用',
      think: '后台在跑',
      muted: '静音',
    },
    thinkLaneHint: '这一拍前台在等后台任务（不是模型的思考过程——模型思考在对话里单独折叠显示）',
    /** 悬停 / 定位读数：`第 12 拍 · 说话 · 10:05:03`。 */
    readout: (index: number, lane: string, clock: string): string => `第 ${index} 拍 · ${lane} · ${clock}`,
    interruptedMark: '打断点',
  },
  conversation: {
    title: '对话',
    hint: '打字、语音、口播、思考与后台任务按时间排开；每段语音可单独回听',
    empty: '这次会话没有留下对话记录。',
    loading: '对话加载中…',
    fromLedger: '由交互台账重建（这条会话早于转写落库）',
  },
  /** 系统提示行里的链路报错：一句人话 +「详情」展开服务端原文（键 = 报错类别，按服务端原文前缀认，见 ActivityParts.noticeKindOf）。 */
  notice: {
    kinds: {
      unconfigured: '没连上语音模型：还没配置模型端点',
      misconfigured: '没连上语音模型：语音模型配置里有一项用不了',
      unreachable: '没连上语音模型：连接失败',
      closed: '与语音模型的连接中途断开了',
      switchFailed: '会话切换没成功，与语音模型的连接已断开',
      busy: '没连上语音模型：语音通道正被另一个会话占用',
      disabled: '会话接入已停用，语音会话没能开始',
      unavailable: '服务端还没就绪，语音会话没能开始',
    },
    details: '详情',
    hideDetails: '收起详情',
  },
  /** 整体空状态（没有 unit、对话、任务时整页只出这一块）：有报错时标题用 notice.kinds，下面接 next 里同类别的一句下一步。 */
  empty: {
    title: '这次会话没有留下内容',
    body: '没有语音、对话，也没有交给后台的任务——可能刚开始就结束了。',
    next: {
      unconfigured: '去设置里填好语音模型端点，再开始新会话。',
      misconfigured: '按详情里的原因改好语音模型配置，再开始新会话。',
      unreachable: '检查端点地址、网络和证书设置后，再开始新会话。',
      closed: '可以直接开始新会话；反复断开时去设置里检查语音模型端点。',
      switchFailed: '开始新会话即可继续。',
      busy: '先结束正在进行的语音会话（可能在桌宠或别的窗口里），再开始新会话。',
      disabled: '去设置里重新启用会话接入，再开始新会话。',
      unavailable: '检查服务端启动日志，确认语音会话依赖的服务都已启动。',
      other: '展开详情看原因。',
    },
    /** 认不出类别的报错（next.other 接在后面）。 */
    otherTitle: '这次会话没能正常进行',
    newSession: '开始新会话',
  },
  tasks: {
    title: '这次会话的后台任务',
    count: (n: number): string => `${n} 个`,
    empty: '没有交给后台的活。',
    steps: (n: number): string => `${n} 步`,
    events: (n: number): string => `${n} 条过程`,
    processEmpty: '这个任务没有留下过程记录。',
    fromLedger: '任务过程由交互台账重建（这条会话早于任务事件落库）',
    open: '打开任务页',
    expand: '展开任务过程',
    collapse: '收起任务过程',
    /** 任务过程里的展示产物徽标（show_card 卡片 / 大段内容块）。 */
    card: '卡片',
    block: '内容',
    result: '结论',
    error: '失败',
    status: {
      pending: '排队中',
      running: '推理中',
      waiting_tool: '工具执行中',
      paused: '已暂停',
      done: '已完成',
      failed: '失败',
      cancelling: '正在停止',
      cancelled: '已停止',
      destroyed: '已销毁',
    },
  },
  stats: {
    title: '这次表现',
    firstReply: '你说完到它开口',
    toolCalls: '工具调用',
    toolCallsValue: (n: number): string => `${n} 次`,
    interrupts: '你打断了',
    interruptsValue: (n: number): string => `${n} 次`,
  },
  toolCallsTitle: '工具调用',
  liveTag: '会话仍在进行',
  resizeAside: '拖拽调整右栏宽度',
};
