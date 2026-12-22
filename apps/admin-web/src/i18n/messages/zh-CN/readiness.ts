/** 就绪中心（侧栏状态点打开的抽屉：全量就绪体检 + 一键处理 + 重新运行安装引导）文案。 */
export const readiness = {
  title: '就绪中心',
  /** 抽屉头部：让体检立即重跑（查询失效）。 */
  refresh: '重新体检',
  close: '关闭',
  /** 总状态句下方的小字。 */
  cadence: '每 30 秒自动体检一次',
  /** 顶部总状态一句话。 */
  summary: {
    checking: '正在体检…',
    unavailable: '体检接口不可用',
    /** 体检接口不可用时的补充说明。 */
    unavailableHint: '读不到 /health/precheck：确认服务端在运行，再点「重新体检」。',
    ready: '一切就绪，可以开始',
    /** 必需项都好了，还有别的项待处理：`可以开始，还有 2 项待处理`。 */
    pending: (n: number): string => `可以开始，还有 ${n} 项待处理`,
    /** 必需项没好：`还差 2 项才能开始`。 */
    blocked: (n: number): string => `还差 ${n} 项才能开始`,
    /** 必需项名单：`语音模型（MiniCPM-o 5.5）、任务模型未就绪`。 */
    blockedNames: (names: string[]): string => `${names.join('、')}未就绪`,
    /** `9/12 项正常`。 */
    counts: (ok: number, total: number): string => `${ok}/${total} 项正常`,
  },
  /** 每行右侧动作的兜底名（服务端没给 action.label 时）。 */
  goHandle: '去处理',
  /** 语音模型一行里注明的当前链路（侧栏状态点原先的语义收进这一行）。 */
  link: {
    /** 体检里没有语音模型项时（老服务端）单独补的那一行的名称。 */
    title: '语音链路',
    /** `当前链路：已连接`。 */
    line: (state: string): string => `当前链路：${state}`,
    /** `当前链路：连不上语音模型（connect ECONNREFUSED）`。 */
    lineWithReason: (state: string, reason: string): string => `当前链路：${state}（${reason}）`,
    /** 已配置、当前没有会话。 */
    idle: '空闲',
    /** 配置还没读到。 */
    unknown: '未知',
  },
  /** 侧栏状态点（展开态一行 / 收起态圆点）：悬停 / 读屏补一句点开是什么。 */
  entry: {
    open: '点开查看就绪中心',
  },
  footer: {
    rerunGuide: '重新运行安装引导',
    rerunGuideHint: '从头再走一遍：选语音模型、填端点、试说一句。',
  },
};
