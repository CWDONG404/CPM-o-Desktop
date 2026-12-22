/**
 * 「setup」面文案（zh-CN 基准）：就绪清单（设置 › 模型与端点顶部 / 引导收尾页共用）。
 * 键名按 用途.细项 命名；带参数的写函数。行状态词里 off / warn / fail 用 common.status，这里只放清单自己的词。
 */
export const setup = {
  /** 体检项的标题与「为什么重要」（键 = 体检 key 的 camelCase：o5-adapter → o5Adapter，perception-kws → perceptionKws）。 */
  essentials: {
    o5Adapter: { title: '语音模型（MiniCPM-o 5.5）', why: '语音会话的对话模型，没有它无法开始说话' },
    brain: { title: '任务模型', why: '「交给后台」的任务由它推理、调用工具并给出结论' },
    asr: { title: '语音转写（ASR）', why: '把你说的话转成文字，会话记录才能搜索、回看' },
    embedding: { title: 'Embedding（记忆检索）', why: '长期记忆按语义召回；本机模型需你点一下下载，不下载只剩关键词全文匹配' },
    perceptionKws: { title: '唤醒词', why: '配合桌宠的「喊名字开始对话」：在「设置 › 桌宠」打开后（默认关），喊一声名字就开始说话，不用伸手点按钮' },
    executor: { title: '子智能体（三方 CLI）', why: '后台把重活派给 Claude Code、Codex 等命令行智能体；它们的提问与审批会转给你' },
    promptFreshness: { title: '提示词可能已过期', why: '存着的提示词里写死了某次会话的信息、引用了已下线的工具或沿用了旧规则，建议恢复默认' },
  },
  /** 前台是 GPT-Live（o5-adapter.dialect=gpt-live）时语音模型行的标题与说明（替换 essentials.o5Adapter）。 */
  o5AdapterGptLive: { title: '语音模型（GPT-Live）', why: '语音会话的对话模型（OpenAI GPT-Live），没有它无法开始说话' },
  /** 行状态词（ok / unknown；其余状态用 common.status.off / warn / fail）。 */
  state: {
    ready: '已就绪',
    unknown: '未知',
  },
  /** 处置按钮文案（服务端没给 action.label 时按行状态兜底）。 */
  action: {
    ok: '看配置',
    off: '去开启',
    warn: '去设置',
    fail: '去设置',
    unknown: '去设置',
  },
  /** 体检 detail 的本地兜底（服务端返回的 detail 原样展示）。 */
  detail: {
    missing: '体检没有返回这一项（对应插件未装载）',
    loading: '正在读取体检结果…',
  },
  /** 清单一句话摘要（开始页收起态 / 引导收尾页）。 */
  summary: {
    checking: '正在检查就绪状态…',
    /** `还不能开始：语音模型（MiniCPM-o 5.5）、任务模型未就绪`。 */
    blocked: (missing: string[]): string => `还不能开始：${missing.join('、')}未就绪`,
    /** `必需项已就绪，4/6 项可用`。 */
    ready: (ok: number, total: number): string => `必需项已就绪，${ok}/${total} 项可用`,
    /** `可以开始；Embedding（记忆检索）待处理`。 */
    attention: (names: string[]): string => `可以开始；${names.join('、')}待处理`,
  },
  /** 清单卡头部。 */
  checklist: {
    title: '就绪清单',
    /** `4/6 项就绪`。 */
    readyCount: (ok: number, total: number): string => `${ok}/${total} 项就绪`,
    runGuide: '运行引导',
    expand: '展开',
    collapse: '收起',
  },
  /** 「提示词可能已过期」提醒：就绪清单行与设置页字段旁共用（原因按体检给的结构化明细拼）。 */
  promptFreshness: {
    action: '去恢复默认',
    fields: {
      brain: { systemPrompt: '任务模型系统提示词' },
      interaction: { taskPrompt: '语音模型任务提示词', delegationContract: '委派纪律', taskPromptEn: '语音模型任务提示词（English）', delegationContractEn: '委派纪律（English）' },
    },
    runtimeContext: '写死了某次会话的运行时上下文（session_id / current_time_iso 等）',
    retiredTools: (tools: string): string => `引用了已下线的工具 ${tools}`,
    legacyRules: {
      'delegate-all-facts': '沿用了旧版委派纪律「客观事实一律委派后台」（现在简单搜索、计算、轻量卡片优先用前台工具）',
      'cron-for-time': '沿用了旧版说法「取当前时间用 cron_schedule」（现在当前时间在会话运行时上下文里，不用建定时任务）',
      'legacy-default': '整段就是旧版的默认文本（新版默认已经改过）',
    },
    fromFile: (line: string): string => `${line}（由配置文件提供，需在配置文件里改）`,
    line: (field: string, reasons: string): string => `${field}：${reasons}`,
    listSep: '；',
    reasonSep: '，',
    toolSep: '、',
    notice: (reasons: string): string => `这段提示词可能已过期：${reasons}。建议恢复默认（不会自动改你的提示词）。`,
    fileHint: '值由配置文件提供：请在配置文件里改这一项（或删掉它回到默认）。',
    restore: '恢复默认',
    restoreConfirm: '用默认值覆盖这段提示词？原来的内容会留在「历史」里，可以找回。',
    restoreConfirmOk: '恢复',
    restored: '已恢复默认',
  },
};
