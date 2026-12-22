/**
 * 「shell」面文案（zh-CN 基准）：应用外壳侧栏（layout/AppShell）、新版本提示（UpdateNotice）、加载态（LoadState）、
 * 会话列表格式化（api/sessions）、语音链路判定措辞（store/voiceLink）、通道展示名（store/sessionPrefs.describeChannels）、
 * 链路状态条（workspace/LinkStatusBar）。键名按 组件.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */
export const shell = {
  /** 侧栏（AppShell）。 */
  sidebar: {
    newSession: '新会话',
    /** 侧栏入口：打开 Coding 前台（开发 = 新标签页，桌面包 = 同一窗口切过去）（独立界面 apps/coding-web）。 */
    openCoding: 'Coding 前台',
    openCodingHint: '打开 Coding 前台：语音交给本机 coding agent 干活',
    searchSessionsAndArtifacts: '搜索会话与成果',
    collapse: '收起侧栏',
    expand: '展开侧栏',
    resizeHandle: '拖拽调整侧栏宽度',
    currentSession: '当前会话',
    /** 跟随态：会话由桌宠（别的窗口）持有，侧栏顶部一行。 */
    heldByPet: '会话进行中（桌宠）',
    /** 置顶保留的历史会话分组名。 */
    pinnedGroup: '已保留',
    voiceModelNotConnected: '未连上语音模型',
    connecting: '连接中…',
    /** 当前会话行：`后台 3 个任务`。 */
    backgroundTasks: (n: number): string => `后台 ${n} 个任务`,
    stillRunning: '后台还在跑',
    /** 历史会话行详情（悬停 / 右键头部）：`5 个任务`。 */
    taskCount: (n: number): string => `${n} 个任务`,
    /** 历史会话行详情（悬停 / 右键头部）：`后台还在跑 2 个`。 */
    stillRunningCount: (n: number): string => `后台还在跑 ${n} 个`,
    /** 会话行右键菜单 / 行尾小图标（「保留」复用 replay.actions.pin）。 */
    menu: {
      open: '打开',
      openChat: '打开对话页',
      unpin: '取消保留',
      copySessionId: '复制会话 ID',
      sessionIdCopied: '已复制会话 ID',
      copyTraceId: '复制 Trace ID',
      traceIdCopied: '已复制 Trace ID',
      copyFailed: '复制失败——浏览器未授权剪贴板',
      pinFailed: (reason: string): string => `操作失败：${reason}`,
      moveTo: '移动到分组',
      moved: (group: string): string => `已移到「${group}」`,
      archive: '归档',
      /** 「保留」「归档」菜单项下的一句说明：保留防自动清理，归档只是收起（「保留」名称复用 replay.actions.pin）。 */
      pinHint: '不会被自动清理（录音、通信记录、任务记录）',
      archiveHint: '从列表收起，随时可恢复，不影响自动清理',
      unarchive: '取消归档',
      delete: '删除',
      /** 行尾「⋯」按钮（点开即右键同款菜单）。 */
      more: '更多操作',
      deleteTitle: '删除这条会话？',
      deleteContent: '会话记录、录音与这次会话的后台任务都会删除，记忆和收藏的画布会保留。删除后不可恢复。',
      deleteHint: '只想把它从列表里收起来，可以用「归档」。',
      deleteOk: '删除',
      deleted: '已删除会话',
    },
    /** 会话分组（侧栏按分组展示；默认分组是虚拟的，不可改名 / 删除）。 */
    groups: {
      /** 列表区顶部小标题栏。 */
      title: '会话',
      defaultName: '默认分组',
      newGroup: '新建分组',
      /** 「移动到分组」子菜单末尾。 */
      newGroupEllipsis: '新建分组…',
      newSessionInGroup: '在此分组新建会话',
      actions: '分组操作',
      rename: '重命名',
      delete: '删除分组',
      empty: '暂无会话',
      createTitle: '新建分组',
      renameTitle: '重命名分组',
      namePlaceholder: '分组名称，比如：周报、客户沟通',
      create: '创建',
      save: '保存',
      duplicate: '已经有同名的分组了，换个名字吧',
      created: (name: string): string => `已新建分组「${name}」`,
      renamed: '已重命名分组',
      deleteTitle: (name: string): string => `删除分组「${name}」？`,
      deleteContent: (n: number): string => (n > 0 ? `组内 ${n} 个会话会移到默认分组，会话本身不会删除。` : '这个分组里没有会话，删掉不影响任何会话。'),
      deleteOk: '删除分组',
      deleted: (n: number): string => (n > 0 ? `已删除分组，${n} 个会话移到了默认分组` : '已删除分组'),
      failed: (reason: string): string => `操作失败：${reason}`,
    },
    /** 会话列表底部的「已归档 (n)」折叠组（没有已归档的会话时不出）。 */
    archive: {
      title: '已归档',
      archived: '已归档，可在列表底部「已归档」里找回',
      unarchived: '已取消归档',
      /** 行详情：`归档于 10-12 14:05`。 */
      archivedOn: (when: string): string => `归档于 ${when}`,
    },
    /** 收起态图标栏。 */
    rail: {
      sessions: '会话列表',
      backToLive: '回到当前会话',
      /** 任务入口的角标说明：`任务 · 3 个进行中`。 */
      tasksRunning: (label: string, n: number): string => `${label} · ${n} 个进行中`,
    },
    empty: '还没有会话。点上面「新会话」开始。',
    /** 链路状态一行的单通道纪律（接在状态措辞后）。 */
    singleVoiceSession: '同一时刻只有一个语音会话',
  },
  /** 侧栏六个入口（顺序与 NAV_ITEMS 一致）。 */
  nav: {
    tasks: '任务',
    artifacts: '成果',
    canvases: '画布',
    memory: '记忆',
    capabilities: '能力',
    automation: '自动化',
    settings: '设置',
  },
  /** 会话命名 / 时间格式化（api/sessions；侧栏、开始页、对话页共用）。 */
  session: {
    /** 无标题会话的兜底名：当天 `14:05 的会话`；非当天 `10-15 14:05 的会话`；不在今年 `2025-12-31 14:05 的会话`（when 由 api/sessions 拼好）。 */
    sessionAt: (when: string): string => `${when} 的会话`,
    /** 进行中的会话：`14:05 起的会话`。 */
    sessionSince: (clock: string): string => `${clock} 起的会话`,
  },
  /** 会话舱（SessionDock，非对话页右下角的迷你舱）：顶部拖动条与窗口按钮、底部控制条的「回到会话」。 */
  dock: {
    /** 顶部拖动条的提示。 */
    dragHandle: '拖动移位',
    /** 展开浮窗按钮：悬停提示 / 读屏名。 */
    panelOpen: '预览 · 转写 · 后台任务',
    panelOpenAria: '展开会话浮窗',
    /** 收起浮窗按钮：悬停提示 / 读屏名。 */
    panelClose: '收起浮窗',
    panelCloseAria: '收起会话浮窗',
    /** 折叠成小圆点按钮：悬停提示 / 读屏名。 */
    minimize: '折叠为小圆点',
    minimizeAria: '折叠会话舱',
    /** 控制条右端的链接（要短：和电平条、六个圆形按钮同一行，舱宽 316px）/ 读屏名与悬停全称。 */
    backToSession: '回到会话 ›',
    backToSessionAria: '回到会话',
  },
  /** 新版本提示（UpdateNotice，仅桌面客户端）。 */
  update: {
    found: (version: string): string => `发现新版本 ${version}`,
    current: (version: string): string => `当前 ${version}`,
    publishedOn: (date: string): string => `发布于 ${date}`,
    skipVersion: '跳过此版本',
    later: '稍后',
    updateNow: '立即更新',
  },
  /** 安装包善后提示（InstallerCleanupNotice，仅桌面客户端）：更新装成功后新版本首次启动弹一次；偏好在 about.update.cleanup。 */
  installerCleanup: {
    updated: (version: string): string => `已更新到 ${version}`,
    /** `安装包 CPM-Harness-0.2.24.dmg（80.1 MB）还留在「下载」文件夹里，要删除吗？`；size 为空时不带括号。 */
    leftover: (name: string, size: string): string => `安装包 ${name}${size !== '' ? `（${size}）` : ''}还留在「下载」文件夹里，要删除吗？`,
    remember: '记住选择，以后不再询问',
    keep: '保留',
    delete: '删除',
    deleted: (name: string): string => `已删除 ${name}`,
    /** 用户点了删除但服务端没删成（不在「下载」目录 / 删失败；update.log 有记录）。 */
    notDeleted: (name: string): string => `未能删除 ${name}，请到「下载」文件夹手动处理`,
    failed: (reason: string): string => `处理安装包失败：${reason}`,
  },
  /** 加载失败态（LoadState.LoadError）。 */
  loadState: {
    defaultHint: '请确认 admin-server 已启动（pnpm --filter @cpmo/admin-server dev），稍后重试。',
    detail: (text: string): string => `详情：${text}`,
  },
  /** 语音模型链路判定措辞（store/voiceLink，纯函数同步取）。 */
  voiceLink: {
    /** 端点描述里的协议后缀：`（协议 semantic-v3）`。 */
    dialect: (dialect: string): string => `（协议 ${dialect}）`,
    label: {
      loading: '链路状态未知',
      unconfigured: '语音模型未配置',
      /**
       * 服务端拒绝开会话、并指明了出错的配置项（session.state.errorField）：端点填了，但某一项用不了。
       * 服务端原文以这句加「：」开头（状态条描述据此去掉重复前缀）。
       */
      misconfigured: '语音模型配置有误',
      /** 同上，出错项是 init 参考音频（TTS Prompt 音频 / System 参考音频：本机 WAV 读不出来、路径口径不对等）。 */
      refAudioUnavailable: '参考音频不可用',
      ready: '语音模型已配置',
      connecting: '正在连接语音模型…',
      /**
       * WS 已连上、网关排队中：`排队中（第 2 位，共 5 人，预计约 1 分钟）`。position=第几位、length=队列里一共几个会话、
       * wait=预计等待（已按 voiceLink.queue 换算好的说法）——网关给了哪项写哪项，一项都没有 → `排队中…`。
       */
      queued: ({ position, length, wait }: { position?: number; length?: number; wait?: string }): string => {
        const where =
          position !== undefined ? `第 ${position} 位${length !== undefined ? `，共 ${length} 人` : ''}` : length !== undefined ? `共 ${length} 人` : undefined;
        const parts = [where, wait !== undefined ? `预计${wait}` : undefined].filter((part): part is string => part !== undefined);
        return parts.length > 0 ? `排队中（${parts.join('，')}）` : '排队中…';
      },
      /** 已分配 worker、等语音模型建好会话（init 处理中，实测 4–25 秒）。 */
      switching: '上下文长度已满，正在处理，输入已暂停…',
      preparing: '模型准备中…',
      /**
       * 冷启动追帧（session.state.catchUp）：会话已建好，模型还在消化等建会话期间积压的音频——仍算准备中。
       * seconds = 服务端按追帧速度估的剩余秒数（估得出才有）；units = 还没送进模型的音频秒数（1 拍 = 1 秒）。
       */
      preparingCatchUp: ({ units, seconds }: { units: number; seconds?: number }): string =>
        seconds !== undefined ? `模型准备中…（还要约 ${seconds} 秒）` : `模型准备中…（还有 ${units} 秒音频待处理）`,
      connected: '语音模型已连接',
      /** 追帧保底到点仍没追上（catchUp.lagging）：照常可用，但后端比实时慢，回应会延迟；units = 比实时晚的秒数。 */
      connectedLagging: (units: number): string => `语音模型已连接（比实时慢约 ${units} 秒，回应会延迟）`,
      failed: '连不上语音模型',
      failedBusy: '语音模型通道被占用',
      failedClosed: '与语音模型的连接已断开',
      failedDisabled: '会话接入已停用',
      failedUnavailable: '语音会话服务未就绪',
    },
    tag: {
      connected: '已连接',
      unconfigured: '未配置',
      /** 未配置档里服务端指明了出错配置项（label.misconfigured / refAudioUnavailable 的短词）。 */
      misconfigured: '配置有误',
      failed: '连接失败',
      connecting: '连接中',
      queued: (position?: number): string => (position !== undefined ? `排队中 · 第 ${position} 位` : '排队中'),
      switching: '处理中',
      preparing: '准备中',
    },
    /** 排队的预计等待（label.queued 的 wait）：不到 1 分钟按秒（向上取整），1 分钟起按分钟（四舍五入）。 */
    queue: {
      waitSeconds: (n: number): string => `约 ${n} 秒`,
      waitMinutes: (n: number): string => `约 ${n} 分钟`,
    },
  },
  /** 通道展示名（sessionPrefs.describeChannels：`文本+语音+视频 · 工具调用`）。 */
  channels: {
    text: '文本',
    voice: '语音',
    video: '视频',
    toolCalls: '工具调用',
  },
  /** 链路状态条（LinkStatusBar；排队那三条会话舱的排队行也用）。 */
  linkStatus: {
    unconfiguredHint: '在「设置 › 模型与端点 › 前台语音模型」填写模型端点（MiniCPM-o 5.5 backend WebSocket 地址）后开始语音会话。',
    /** 服务端指明了出错配置项、却没给原因原文时的说明（有原文时说明行直接显示原文）。 */
    misconfiguredHint: '点「去设置」改好标出的这一项，再重新开始会话。',
    modelEndpoint: '模型端点：',
    /** 网关排队提示的说明行（标题是 voiceLink.label.queued）。 */
    queueHint: '轮到你时会自动连上语音模型，不用重新开始。',
    /** 网关给的排队编号（ticket_id；排障 / 对照网关队列用）：`排队编号：q_befaa6ff4f44`。 */
    queueTicket: (id: string): string => `排队编号：${id}`,
    /** 排队提示旁的按钮：结束这次会话（模型连接随之断开，网关取消这次排队）。 */
    cancelQueue: '取消排队',
    /** 已分配 worker、语音模型还在建会话（init 预填 system，v4 实测十几到二十几秒）：标题是 voiceLink.label.preparing。 */
    preparingHint: '语音模型正在准备这次会话（要十几秒），接通后就能说话；这期间可以随时结束会话。',
  },
};
