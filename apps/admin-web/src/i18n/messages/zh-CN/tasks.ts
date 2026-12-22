/**
 * 「tasks」面文案（zh-CN 基准）：任务页（pages/TasksPage）与任务分组纯函数（store/taskGroups）。
 * 任务状态与「N 步」复用 replay.tasks（回放页任务卡同一套词），会话任务数复用 shell.sidebar.taskCount。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const tasks = {
  description: '后台替你干的活，按会话归组',
  /** 任务列表读失败时的标题（LoadError）。 */
  listTitle: '任务列表',
  tabs: {
    background: '后台任务',
    todo: '待办',
    cron: '定时',
  },
  filters: {
    bySession: '按会话',
    /** `只看进行中` / `只看进行中 3`。 */
    active: (n: number): string => (n > 0 ? `只看进行中 ${n}` : '只看进行中'),
    /** `失败` / `失败 2`。 */
    failed: (n: number): string => (n > 0 ? `失败 ${n}` : '失败'),
    activeHint: '进行中的任务一直在列表里（不会移出内存），这个数是全的',
    failedHintAll: '已经翻到最早的任务，这个数是全的',
    failedHintPartial: '只数已加载的任务；更早的失败任务点列表底部「加载更早的任务」翻出来',
  },
  /** 任务行（状态词走 replay.tasks.status，「N 步」走 replay.tasks.steps，等首条进度走 chat.subtasks.awaitingProgress）。 */
  row: {
    /** 排队中的追加消息条数。 */
    pendingSends: (n: number): string => `追加 ${n}`,
    openPipes: (n: number): string => `管道 ${n}`,
    /** 最新进度 / 最新消息之后的相对时刻：`（28s 前）`。 */
    ago: (seconds: number): string => `（${seconds}s 前）`,
  },
  /** 分组（组头 + store/taskGroups 产出的标题与副标题）。 */
  group: {
    currentTag: '当前会话',
    continuingTag: '会话已结束 · 后台继续',
    backToSession: '回到会话',
    replay: '回放',
    /** 会话记录已清理时的兜底组名：`会话 8f2a41b0`。 */
    sessionFallback: (id: string): string => `会话 ${id}`,
    /** 组头副标题里的一笔：结束会话时选了让后台继续。 */
    continued: '结束时你选了「让后台做完」',
    /** 组头副标题里的一笔：`会话结束后又做完 2 个`。 */
    doneAfterEnd: (n: number): string => `会话结束后又做完 ${n} 个`,
    cron: {
      title: '定时任务',
      meta: '到点自动发起 · 不属于任何语音会话',
    },
    orphan: {
      title: '自动化 / 对外接口触发',
      meta: '不属于任何语音会话',
    },
  },
  empty: {
    active: '现在没有进行中的任务。',
    failedAll: '没有失败的任务。',
    failedLoaded: '已加载的任务里没有失败的。',
    none: '还没有后台任务——在对话里让助手办点重活，任务会出现在这里。',
  },
  /** 右栏「需要你看一眼」：最近一个没做成的任务。 */
  attention: {
    title: '需要你看一眼',
    /** 任务名（加粗）之后的半句：`没做成：合同 PDF 是扫描件…`。 */
    failed: (reason: string): string => `没做成：${reason}`,
    unknownReason: '未知原因',
  },
  /** 右栏计数（内存台账口径见 hint）。 */
  ledger: {
    loaded: (n: number): string => `已加载 ${n} 个任务`,
    total: (n: number): string => `共 ${n} 个任务`,
    hint: '列表先显示内存里的任务：进行中的、开着的会话里的，加上对话任务和定时 / 规则 / 对外接口发起的任务各最近 200 个（子任务随父任务，按最后活动时间算；服务刚重启时是最近 200 条）。更早的还在本地库（brain_tasks），点列表底部「加载更早的任务」翻出来。计数只算已加载的顶层任务，子任务折叠在父任务下',
  },
  /** 列表底部「加载更早的任务」。 */
  earlier: {
    button: '加载更早的任务',
    loading: '正在翻库…',
    noneNew: '这次没翻出新的任务，再点一次接着往前翻',
    added: (n: number): string => `又翻出 ${n} 个更早的任务，已并入上面各组`,
    addedWithFailed: (n: number, failed: number): string => `又翻出 ${n} 个更早的任务（其中失败 ${failed} 个），已并入上面各组`,
    pending: '更早的任务还在本地库里',
    exhausted: '已经翻到最早的任务，列表里就是全部任务',
    scopeNote: '分组、筛选和计数只算已加载的',
    /** 结果句 + 后续说明拼成一行（分隔标点按语言）。 */
    note: (lead: string, tail: string): string => `${lead}；${tail}`,
    loadFailed: (reason: string): string => `加载更早的任务失败：${reason}`,
  },
};
