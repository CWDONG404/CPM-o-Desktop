/**
 * 「pet」面文案（zh-CN 基准）：桌宠页（pet.html）上的界面文字——状态条 / 圆球字幕 / 气泡小件 /
 * 右键菜单（浏览器退化）/ 各种提示都从这里取（工程要求：界面文字不进业务逻辑）。其它语言文件
 * 结构必须与之一致（TS 类型强制）。纯函数（status.ts / cua.ts / shell.ts 的 buildPetMenu）
 * 以本包为缺省参数，保证不传文案时行为与中文版一字不差。
 */
export const pet = {
  /**
   * 喊名字开始对话（配置 pet.wakeToTalk，契约 docs/desktop-pet.md §11）：开着且待机时状态条的写法——
   * armed = 麦克风开着在等唤醒词（也是「麦克风为什么一直亮着」的交代）；kwsUnavailable = 服务端唤醒词引擎没在跑
   * （唤醒词开关关了 / 模型缺失 / 唤醒词列表为空）；micDenied = 系统 / 浏览器没给麦克风权限。
   */
  wake: {
    armed: '待机 · 喊名字就能叫我',
    kwsUnavailable: '待机 · 唤醒词没在运行',
    micDenied: '待机 · 没有麦克风权限，喊名字叫不醒我',
  },
  /** 状态条 / 圆球字幕的文案（src/pet/status.ts 的状态机；契约 §7）。 */
  status: {
    idle: '待机',
    connecting: '连接中',
    listening: '聆听中',
    thinking: '思考中',
    tool: '执行工具',
    speaking: '说话中',
    error: '异常',
    /** 主面板持有会话时（契约 §1 / §7）。 */
    heldByMain: '会话进行中（主面板）',
    /** listening 且静音。 */
    muted: '已静音',
    /** 会话切换中（session.switching：上下文压缩）。 */
    switching: '上下文长度已满，正在处理…',
    /** 连接中：网关排队（带 / 不带排队位置）。 */
    queued: '排队中',
    queuedAt: (position: number): string => `排队中 · 第 ${position} 位`,
    /** 连接中：模型准备中。 */
    preparing: '模型准备中',
    /** 异常短文案（按 session.state.errorKind；完整原因在 notice）。 */
    errorUnconfigured: '语音模型未配置',
    errorBusy: '通道被占用',
    errorClosed: '连接已断开',
    errorDisabled: '会话接入已停用',
    errorUnavailable: '服务未就绪',
    errorUnreachable: '连接失败',
  },
  /** 圆球待机字幕（PetApp orbLabel：待机且没有别的附注时的召唤语）。 */
  orb: {
    tapToTalk: '点击圆球开始对话',
    tapToCommand: '点击圆球说指令',
  },
  /** 「只操作电脑」（pet.mode='cua'，src/pet/cua.ts：通道阶段 / 指令进度的文案）。 */
  cua: {
    idle: '待机 · 点我说指令',
    connecting: '准备中',
    listening: '在听指令',
    hearing: '听写中',
    planning: '规划中',
    running: '执行中',
    /** 收尾一行：成功 / 失败。 */
    done: '完成',
    failed: '没能完成',
    /** 逐步动作里某一步失败（后面拼原因）。 */
    stepFailed: '没做成',
    /** 某一步被跳过的后缀。 */
    skipped: '（跳过）',
  },
  /** 右键菜单（浏览器退化的页内菜单 src/pet/shell.ts buildPetMenu；原生菜单的文案在壳里，同一组词）。 */
  menu: {
    endConversation: '结束对话',
    startConversation: '开始对话',
    interrupt: '打断',
    unmute: '取消静音',
    mute: '静音麦克风',
    hideMain: '隐藏主面板',
    showMain: '显示主面板',
    openChat: '打开对话页',
    mode: '模式',
    modeDuplex: '语音对话',
    modeCua: '指令操作',
    roles: '角色',
    size: '大小',
    sizes: { s70: '小', s100: '中', s140: '大', s200: '特大' },
    pin: '置顶',
    pinAlwaysOnTop: '始终置顶',
    pinDesktop: '普通层级',
    hidePet: '隐藏桌宠',
    openSettings: '桌宠设置…',
    quit: '退出 CPM-o Desktop',
  },
  /** 页面里的提示条 / 配置写入结果（PetApp）。 */
  notice: {
    noRoles: '没有可用的角色包',
    lockedKey: '该项由配置文件锁定',
    noPetConfig: '服务端没有桌宠配置（pet），请升级应用',
    saveFailed: (reason: string): string => `设置失败：${reason}`,
    roleSwitchEndFirst: '切换角色需要先结束当前会话',
    roleSwitchEnded: '切换角色需要结束当前会话，已为你结束并切换',
    modeSwitchEndFirst: '切换模式需要先结束当前会话',
    modeSwitchEnded: '切换模式需要结束当前会话，已为你结束并切换',
    /** 「只操作电脑」查不到状态（src/pet/useCua.ts start 的兜底提示）。 */
    cuaStatusUnavailable: '查不到「指令操作」的状态，确认应用已启动后重试',
  },
  /** 桌宠页小件（src/pet/Bubbles.tsx）上的文字：状态条 / 气泡 / 按钮 / 卡片。 */
  ui: {
    openMenuTitle: '右键打开桌宠菜单',
    backgroundTasksTitle: '后台正在执行的任务',
    backgroundTasks: (count: number): string => `后台任务 ${count}`,
    closeNoticeHint: '点击关闭提示',
    typePromptHint: '点击输入文字',
    closeNotice: '关闭提示',
    closeBubble: '关闭气泡',
    interrupted: '已打断',
    textInputLabel: '输入文字',
    textInputPlaceholder: '输入文字，回车发送',
    textInput: '文本输入',
    collapseToLine: '收起为单行',
    closeInput: '关闭输入框',
    boardPlaceholder: (sendKey: string): string => `输入内容…（Enter 换行，${sendKey} 或点击按钮发送，Esc 收起）`,
    charCount: (count: number, sendKey: string): string => `${count} 字 · ${sendKey} 发送`,
    send: '发送',
    textPlaceholder: '输入文本…',
    enlargeInput: '放大输入框',
    collapseInput: '收起输入框（Esc）',
    /** 结束二选一（还有后台任务在跑）。 */
    endChoiceTitle: '结束对话',
    endChoiceHead: '结束这次会话？',
    endChoiceLead: '还有',
    endChoiceTasks: (count: number): string => `${count} 个后台任务`,
    endChoiceRun: '在跑',
    keepBackground: '让后台做完',
    keepBackgroundTitle: '任务继续在后台跑，做完的结果放进「成果」和「任务」',
    stopTasks: '停止任务',
    stopTasksTitle: '立刻中断推理和工具执行',
    cancel: '取消',
    /** 授权 / 提问小卡（store/prompts 队列）。 */
    authorizeTitle: '后台请求授权',
    askTitle: '后台想问你一下',
    timerAuthTitle: '超时按拒绝',
    timerAskTitle: '不答按默认',
    deny: '拒绝',
    allow: '允许',
    freeTextOption: '或者自己写一句',
    answerPlaceholder: '输入回答…',
    submit: '提交',
  },
};
