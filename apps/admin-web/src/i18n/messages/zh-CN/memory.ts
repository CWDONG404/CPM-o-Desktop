/**
 * 「memory」面文案（zh-CN 基准）：记忆页（pages/MemoryPage + MemoryForegroundCard + memoryParts 的预算条）
 * 与记忆相关的共用词——memory_l2 条目类别名，记忆页 L2「类别」列与成果页卡片标签 / 筛选同用这一份。
 * 命名空间说明弹层（memoryParts.NamespaceHelpModal）的正文仍写在页面里（整段迁移另记）。
 * 键名按 区块.用途 命名；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const memory = {
  /** memory_l2.kind → 类别名（成果页把后台命令输出也当一类：run）；不认识的 kind 原样显示（utils/memoryKinds.memoryKindLabel）。 */
  kinds: {
    artifact: '工件',
    note: '笔记',
    distilled: '提炼',
    fact: '事实',
    run: '命令输出',
  },
  description: '它记得什么：长期记忆（偏好 / 事实 / 约定 / 待办）与 L2 可检索资料；前台会话的压缩状态在最后',
  /** 记忆接口读失败时的标题（LoadError）。 */
  loadErrorTitle: '记忆数据',
  /** 卡片标题旁问号的读屏名：`长期记忆是什么`。 */
  hintAria: (title: string): string => `${title}是什么`,
  namespace: {
    label: '当前命名空间',
    help: '命名空间说明',
  },
  /** 索引健康一行（术语 FTS 不译）。 */
  indexHealth: {
    label: '索引健康：',
    vectorTerm: '向量',
    vectorDegraded: ' · 向量路降级（未配 embedding key）',
    segmenterUnavailable: ' · 分词层不可用（中文召回受限）',
  },
  search: {
    placeholder: '搜记忆：关键词或语义描述（FTS5 + 向量混合检索）',
    idleHint: 'L2 走服务端混合检索（BM25+向量+RRF）；长期记忆本地过滤',
    hits: (n: number): string => `L2 服务端召回 ${n} 条`,
    unavailableTitle: '混合检索接口不可用',
    unavailableDetail: '检索走 /api/v1/memory/search——接通 core memory/search 网关后可用；列表数据不受影响。',
    degraded: (notice: string): string => `检索降级：${notice}`,
  },
  l1: {
    title: '长期记忆',
    extra: '跨会话记住的偏好、事实、约定、待办和经历，含语音对话压缩出的',
    empty: '还没有长期记忆——语音对话压缩、任务收尾提炼或任务模型主动记下后会出现在这里',
    /** 由语音对话压缩出的事件旁的标签；悬停显示会话 id。 */
    fromConversation: '对话',
    conversationHint: (sessionId: string) => `来自语音会话 ${sessionId}`,
    /** 不注入语音模型的条目（已完成待办 / 经历 / 被取代）在 ~tokens 列的说明。 */
    notInjected: '不注入',
    columns: {
      kind: '类别',
      content: '内容',
      status: '状态',
      /** 估算 token 数列（符号不译）。 */
      tokens: '~tokens',
    },
  },
  l2: {
    title: 'L2 汇总提炼层',
    extra: '仅任务模型与搜索访问 · 按任务分区',
    empty: 'L2 还没有提炼记录——给任务模型派一个后台任务试试',
    emptyQuery: (keyword: string): string => `没有与「${keyword}」相关的 L2 条目`,
    columns: {
      title: '标题',
      kind: '类别',
      task: '任务',
      preview: '预览',
      score: '命中分',
      time: '时间',
    },
  },
  /** 长期记忆注入 token 预算条（memoryParts.TokenBudgetBar）。 */
  budget: {
    label: '注入预算（system.segments 内）',
    adjust: '调预算',
    usage: (used: number, budget: number): string => `~${used} / ${budget} tokens`,
    usageOver: (used: number, budget: number): string => `~${used} / ${budget} tokens · 超预算`,
    /** 预算读不到 / 读取中：`~50 tokens · 预算读取中…`。 */
    usageUnknown: (used: number, reason: string): string => `~${used} tokens · ${reason}`,
    unavailable: '预算读不到（配置接口不可用）',
    loading: '预算读取中…',
    meterAria: '长期记忆注入 token 预算占用',
  },
  /** 前台会话记忆卡（MemoryForegroundCard）。 */
  foreground: {
    title: '前台会话记忆（压缩状态）',
    settings: '压缩设置',
    modelLabel: '压缩模型：',
    modelLink: '后台任务模型',
    empty: '新会话开始后会在这里显示压缩状态',
    columns: {
      session: '会话',
      status: '状态',
      version: '版本',
      summary: '最新窗口摘要',
      events: '事件记忆',
    },
    statuses: {
      disabled: '已停用',
      unconfigured: '未配置后台模型',
      compressing: '压缩中',
      retrying: '等待重试',
      idle: '等待压缩窗口',
    },
    /** 摘要太长时的「展开」符。 */
    expand: '展开',
    noSummary: '尚无摘要',
    noEvents: '尚无事件记忆',
    eventCount: (n: number): string => `${n} 个事件 · 展开查看详情`,
    /** 压缩失败行：一句人话（compressionErrors）+ 失败次数 + 去检查配置。 */
    error: {
      failures: (n: number): string => `（已失败 ${n} 次）`,
      failuresRetrying: (n: number): string => `（已失败 ${n} 次，稍后自动重试）`,
      checkModel: '检查任务模型配置',
      detail: '详情',
      hideDetail: '收起详情',
    },
    /** 展开后的事件明细表。 */
    events: {
      kinds: {
        episode: '事件',
        fact: '事实',
        preference: '偏好',
        decision: '决定',
        task: '任务',
        legacy: '旧版摘要',
      },
      statuses: {
        open: '未完成',
        completed: '已完成',
        superseded: '已更正/取代',
        unknown: '未确认',
      },
      columns: {
        event: '事件',
        content: '内容',
        sources: '原文引用',
      },
      time: (time: string): string => `事件时间：${time}`,
      participants: (names: string): string => `参与者：${names}`,
      /** 参与者之间的分隔符。 */
      participantsSeparator: '、',
      legacyNote: '包含旧版摘要，部分内容无法追溯原文',
      /** 原文引用：`记录 120 [0, 48)`。 */
      source: (recordId: number, start: number, end: number): string => `记录 ${recordId} [${start}, ${end})`,
    },
  },
  /** 前台会话记忆压缩失败码 → 一句人话（utils/memoryDisplay.compressionErrorText）。 */
  compressionErrors: {
    timeout: '压缩超时：任务模型没在时限内返回',
    auth: '任务模型拒绝了请求：鉴权没通过，多半是 API Key 不对',
    notFound: '任务模型找不到接口：端点地址或模型名可能写错了',
    rateLimited: '任务模型限流了：请求太频繁或额度用完',
    serverError: (status: number): string => `任务模型服务出错了（HTTP ${status}）`,
    httpError: (status: number): string => `任务模型返回了错误（HTTP ${status}）`,
    invalidFormat: '任务模型的输出不符合压缩格式',
    incomplete: '任务模型的输出不完整（可能被截断）',
    unknown: '压缩失败',
  },
  /** 术语就地释义（tooltip；术语本身保留不改名）。 */
  terms: {
    l1: '长期记忆：任务收尾时提炼、或任务模型用 memory_l1_update 记下的偏好、事实、约定和待办，按标题归并、可更新状态。每次语音会话开始和每个后台任务开始时注入（只注入偏好 / 事实 / 约定与未完成待办），所以受条数与 token 预算约束；search_memory 也能检到。',
    l2: 'L2 提炼层：每个后台任务收尾时提炼的完整记录与资料。不直接注入语音模型，只有任务模型和搜索能查到。',
    fts: 'FTS：SQLite FTS5 全文索引，按关键词召回（BM25 排序）。数字是已入索引条数 / L2 总条数。',
    vector: '向量：embedding 语义索引，按意思相近召回（KNN），再和 FTS 的结果用 RRF 融合排序。没配 embedding 时只走 FTS。',
  },
};
