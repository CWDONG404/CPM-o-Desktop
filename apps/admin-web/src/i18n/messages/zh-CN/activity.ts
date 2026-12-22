/**
 * 「activity」面文案（zh-CN 基准）：会话活动流与后台任务过程的共用件——对话页活动流（ActivityStream）、
 * 回放页对话流与任务过程、任务页输出流、委派展开面板都从这里取。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
/** 委派动作标记里的任务指代（有原话点名，没有就泛指）与原话尾巴（「：原话」）。 */
const taskName = (task?: string): string => (task !== undefined && task !== '' ? `任务「${task}」` : '后台任务');
const said = (text?: string): string => (text !== undefined && text !== '' ? `：${text}` : '');

export const activity = {
  /** 活动流的可访问名（role=log）。 */
  streamLabel: '会话活动流',
  /** 对话页活动流的空态。 */
  empty: '还没有会话活动——连接后对着麦克风说几句，话语、后台任务与打断都会按时间流到这里',
  roles: {
    assistant: '助手',
    user: '我',
  },
  /** 系统提示行（会话里的提示 / 状态说明，不是任何一方说的话）。 */
  notice: '系统提示',
  /** 后台任务中间消息的类别徽标。 */
  taskKinds: {
    progress: '进度',
    tool_call: '调用工具',
    tool_result: '工具结果',
    control: '追加指令',
    assistant: '后台回复',
    thinking: '思考',
    subagent: '子智能体',
    question: '提问',
    answer: '回答',
  },
  /** 任务消息悬停说明：`第 3 轮 · seq 12`。 */
  iteration: (iteration: number, seq: number): string => `第 ${iteration} 轮 · seq ${seq}`,
  /** 思考折叠块（模型思考 / 后台任务的思考消息共用；默认折叠、弱化显示）。 */
  think: {
    label: '思考',
    live: '思考中…',
    expand: '展开思考',
    collapse: '收起思考',
    chars: (n: number): string => `${n} 字`,
  },
  /**
   * 过程组（Codex 式收纳：思考 / 「已转入后台任务」芯片 / 中间消息 / 返回标记四合一）：
   * 组头一行 = 状态词 · N 步 · 耗时 · 摘要；进行中的组头用 phases 的阶段词。
   */
  process: {
    /** 思考组组头（终态 / 进行中）。 */
    thinking: '思考',
    thinkingLive: '思考中…',
    /** 委派组：排队 / 进行中但还没有结构化进度与中间消息。 */
    queued: '排队中',
    running: '后台处理中',
    cancelling: '正在停止…',
    done: '已完成',
    failed: '失败',
    cancelled: '已停止',
    /** 会话结束后才落终态（让后台做完）：结论没有口播——组头短标 + 悬停全句。 */
    afterEndShort: '未口播',
    afterEnd: '后台在会话结束后才完成，结论没有口播',
    steps: (n: number): string => `${n} 步`,
    segments: (n: number): string => `${n} 段`,
    subtasks: (done: number, total: number): string => `子任务 ${done}/${total}`,
    /** 展开体里进行中的尾行。 */
    processing: '后台正在处理…',
    expand: '展开过程',
    collapse: '收起过程',
    groupAria: (title: string): string => `后台任务过程：${title}`,
    thinkAria: '模型思考过程',
    viewTrace: '查看轨迹',
  },
  /**
   * 前台委派动作标记（对话流里一行小芯片，落在动作发生的时刻；数据 = delegation.action，老会话按已有帧重建）：
   * 每次前台把话交给后台 / 查进度 / 取消都留一条，看得出这句话被怎么处置了。新建任务不另出芯片——过程组组头就是它的标记。
   * task = 任务原话（已截短，缺省时泛指「后台任务」）；text = 这次交给后台的原话。
   */
  actions: {
    append: (task?: string, text?: string): string => `已补充到${taskName(task)}${said(text)}`,
    appendOverCap: (task?: string, text?: string): string => `并行任务已满，已补充到${taskName(task)}${said(text)}`,
    answer: (task?: string, text?: string): string => `已回答${taskName(task)}的提问${said(text)}`,
    newAfterFinished: (task?: string): string => `${taskName(task)}已在收尾，这句另开了新任务`,
    cancel: (task?: string): string => `已取消${taskName(task)}`,
    cancelAll: (n: number): string => `已取消全部任务（${n} 个）`,
    cancelFollowUp: (task?: string): string => `已停止${taskName(task)}，按新要求另开任务`,
    cancelPending: (task?: string): string => `${taskName(task)}已在停止中`,
    cancelEnded: (task?: string): string => `${taskName(task)}已经结束，没有可取消的`,
    query: (task?: string): string => `查询了${taskName(task)}的进度`,
    queryMany: (n: number): string => `查询了 ${n} 个任务的进度`,
    queryNone: '查询了后台进度：没有在办的任务',
    unqueried: '助手没去查进度',
    unqueriedReported: '助手没去查进度，已自动补报',
    rejected: {
      empty: '没有转入后台：委派内容是空的',
      disabled: '没有转入后台：委派功能没有开放',
      backendOff: '没有转入后台：本会话不接后台',
      targetStopped: (task?: string): string => `${taskName(task)}已停，这句没有再转过去`,
      promptClosed: '提问已经关闭，这句回答没有转过去',
      generic: '没有转入后台',
    },
    /** 相邻的同类动作合并：`×3`。 */
    repeat: (n: number): string => `×${n}`,
    /** 工具调用来源标注（前台 = MiniCPM-o 5.5 发起；后台 = brain ReAct 自己发起）。 */
    originFrontend: '前台调用',
    originBackground: '后台调用',
    /** 芯片的可访问名。 */
    aria: (text: string): string => `委派动作：${text}`,
  },
  /** 结构化进度的阶段词（BrainTaskProgress.phase；任务页进度一句话与过程组组头共用）。 */
  phases: {
    queued: '已入队',
    thinking: '推理中',
    tool: '执行工具',
    awaiting_auth: '等待授权',
    awaiting_user: '等你回答',
    finalizing: '整理结论',
    cancelling: '正在停止',
    done: '已完成',
    failed: '已失败',
    cancelled: '已取消',
  },
  /** 进度一句话的拼接件（formatProgress）：note / parallel / tool 自带前导分隔符（中文「：」不带空格）。 */
  progress: {
    round: (round: number, maxRounds: number): string => `第 ${round}/${maxRounds} 轮`,
    elapsed: (seconds: number): string => `已 ${seconds}s`,
    note: (note: string): string => `：${note}`,
    parallel: (done: number, total: number, tools: readonly string[]): string => ` 并行 ${done}/${total}${tools.length > 0 ? `（${tools.join('、')}）` : ''}`,
    tool: (tool: string): string => ` ${tool}`,
  },
  /** 隐式时间戳（悬停才显）与时间分隔线。 */
  time: {
    /** 悬停时间戳的可访问名 / title：`时刻 14:03:21`。 */
    at: (clock: string): string => `时刻 ${clock}`,
    /** 流首「上一会话」行：`上一会话 · 今天 14:00–14:20`。 */
    previousSession: (range: string): string => `上一会话 · ${range}`,
  },
  /** 过程组展开体 / 右栏任务卡里的结论按需展开（GET /tasks/:id 取全文）。 */
  result: {
    viewDone: '查看结论',
    viewFailed: '查看失败原因',
    viewCancelled: '查看停止说明',
    collapse: '收起',
    chars: (count: string): string => `（${count} 字）`,
    loading: '正在取全文…',
    summaryOnly: '（全文取不到：任务不在当前台账，这里显示的是摘要）',
  },
  /** 对话页用户气泡里的临时字（两遍式第一遍）悬停说明。 */
  partialHint: '说话期间的临时字（边说边出字），这一段说完后会换成更准的定稿',
  voice: {
    untranscribed: '未转写',
    untranscribedHint: '这段语音还没有文字——可能是语音转写关着、本机模型还在后台下载，或这一段转写失败；到「设置 › 模型与端点 › 语音转写」看状态',
  },
  /** ▶ 口播回放钮（独立音频通道；实时口播中让位）。 */
  playback: {
    yielding: '实时口播中，回放已让位（不与实时输出混音）',
    notStored: '录音段尚未落库（未收段或录音未启用）',
    noAudioText: '该段无音频文件（纯文字段）',
    noAudio: '该段无音频文件',
    pause: '暂停回放',
    playUtterance: '回放这段话语（独立音频通道，不影响实时链路）',
    playVoice: '回放这段语音（独立音频通道，不影响实时链路）',
    utteranceAria: (who: string, playing: boolean): string => `${playing ? '暂停' : ''}回放：${who}的话语`,
    voiceAria: (playing: boolean): string => `${playing ? '暂停' : ''}回放：我的语音段`,
  },
  /** 长列表分批渲染（回放页大会话）：`再显示 200 条（还剩 512 条）`。 */
  showMore: (batch: number, remaining: number): string => `再显示 ${batch} 条（还剩 ${remaining} 条）`,
};
