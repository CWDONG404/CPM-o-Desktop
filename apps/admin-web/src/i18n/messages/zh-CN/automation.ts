/**
 * 「automation」面文案（zh-CN 基准）：自动化页（pages/RulesPage）。规则表「规则」列的一行摘要
 * （utils/ruleSummary）：触发内容 → 动作内容，规则 id 降为下面一行小号灰字。触发 / 动作的类型在旁边两列，这里只写内容；
 * 「唤醒与人脸」页签的引擎状态卡（pages/RulePerception + perceptionStatusModel）。
 * 自动化页其余文字仍写在页面里（旧代码，整页迁移另记），新增或改动的文案一律加在这里。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const automation = {
  ruleSummary: {
    /** 触发与动作之间的箭头（两边留白由界面排）。 */
    arrow: '→',
    /** 听到的词、要说的话加引号：`「早上好」`。 */
    quote: (text: string): string => `「${text}」`,
    /** 多个关键词 / 人 / 定时任务。 */
    list: (items: string[]): string => items.join('、'),
    /** 人脸规则没指定人（或通配 *）：谁被认出来都触发。 */
    anyPerson: '任何已注册的人',
    /** 定时规则没指定定时任务（或通配 *）。 */
    allSchedules: '全部定时任务',
    /** 定时规则没绑定定时任务、也没记 cron 表达式。 */
    unboundSchedule: '未绑定定时任务',
    /** 只记了 cron 表达式的旧定时规则。 */
    cronExpr: (expr: string): string => `cron ${expr}`,
    /** 该填的参数是空的。 */
    notSet: '未填写',
    /** 摘要被省略时的悬停全文，分两行：`触发：…` / `动作：…`。 */
    tooltipTrigger: (trigger: string): string => `触发：${trigger}`,
    tooltipAction: (action: string): string => `动作：${action}`,
  },
  /**
   * 「唤醒与人脸」页签的引擎状态卡。要点：引擎「已就绪」≠ 有人在听——会话外喊名字要桌宠开着「喊名字开始对话」（pet.wakeToTalk，默认关）
   * 并且武装上（桌宠显示着、没有进行中的对话、麦克风开得了），卡片按 /perception/status 的 wakeFeed.armed 如实说「正在听 / 没有在听」；
   * 桌面版的唤醒词模型随应用安装（启动时拷进数据目录），不让用户以为要自己下载。
   */
  perception: {
    title: '唤醒与人脸检测',
    notWired: '唤醒与人脸检测接口未接入',
    notWiredDetail: '接通 core perception 网关后这里显示唤醒词 / 人脸引擎状态。',
    engine: { kws: '唤醒词检测（KWS）', face: '人脸触发' },
    /** 引擎状态：已就绪 = 模型加载好、可以接声音 / 画面（不代表此刻有人在听）；不可用 = 桌面版人脸（模型因许可不随应用提供）。 */
    state: { ready: '已就绪', degraded: '已降级', off: '已关闭', unavailable: '不可用' },
    /** 关着时的指路：后接链接「本页「设置」›「唤醒与人脸检测」」。 */
    turnOnIn: '在这里打开：',
    /** 引擎启动失败（模型齐全但起不来）的原因，原文跟在后面。 */
    failed: (detail: string): string => `启动失败：${detail}`,
    keywordsLabel: '唤醒词',
    keywordsEmpty: '还没有唤醒词',
    editKeywords: '修改',
    /** 唤醒词逐个加引号。 */
    quote: (word: string): string => `「${word}」`,
    /** 唤醒词列表（展示用）。 */
    list: (items: string[]): string => items.join('、'),
    /** 「喊 X 或 Y」里的 X 或 Y。 */
    either: (items: string[]): string => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join('、')}或${items[items.length - 1]}`),
    /** 桌面版：模型随应用安装。 */
    modelBundled: '唤醒词模型随应用自带，不用另外下载。',
    /** 源码 / 开发环境缺模型：后接可复制的下载命令。 */
    missingDev: (list: string): string => `缺少模型文件（${list}），这项能力先停用了。开发者在项目根目录运行下面的命令下载，重启服务后生效：`,
    /** 桌面版缺唤醒词模型（随包带、启动时补齐，正常不会出现）。 */
    missingDesktopKws: (list: string): string =>
      `应用自带的唤醒词模型没能放进数据目录（缺 ${list}），这项能力先停用了。重启 CPM-o Desktop 会自动补齐；还不行请重新安装。`,
    /** 桌面版没有人脸模型：因许可限制不随应用提供。 */
    missingDesktopFace: '人脸模型因许可限制不随应用提供，所以用不了人脸触发。',
    /** 人脸库人数 + 去调阈值：`人脸库已注册 N 人 · 匹配阈值与迟滞参数在` + 链接 + `调整`。 */
    gallery: (count: number): string => `人脸库已注册 ${count} 人 · 匹配阈值与迟滞参数在`,
    galleryAfter: '调整',
    /** 「喊名字开始对话」（pet.wakeToTalk）区块。 */
    wake: {
      /** 还没有唤醒词时句子里的「X」。 */
      anyWakeWord: '唤醒词',
      title: '喊名字开始对话',
      /** 状态句（words = 已加引号、用「或」连起来的唤醒词）。 */
      listening: (words: string): string => `桌宠正在听：喊${words}就开始对话。`,
      off: (words: string): string => `没开：现在喊${words}不会开始对话。`,
      notListening: '开着，但现在没有在听。',
      petHidden: '开着，但桌宠现在没有显示，所以没有在听。',
      kwsNotRunning: '开着，但唤醒词检测没在运行，喊名字叫不醒。',
      /** 老服务端（不报有没有在听）：只讲条件。 */
      unknown: (words: string): string => `开着：桌宠显示着、又没有进行中的对话时，喊${words}就开始对话。`,
      /** 关着时的补充：打开后会怎样 + 隐私。 */
      offHint: '打开后，桌宠显示着、又没有进行中的对话时就会听。听的时候麦克风保持打开（系统的麦克风指示灯会亮），声音只在本机识别唤醒词，不录音。',
      /** 开着但没在听 / 老服务端：什么时候才听。 */
      conditions: '只在桌宠显示着、没有进行中的对话、有麦克风权限时听；对话中喊唤醒词不会另开对话。',
      /** 浏览器里（非桌面客户端）没有桌宠窗口。 */
      browserHint: '浏览器里没有桌宠窗口；打开 /pet 预览时那一页会听。',
      switchOn: '已开启',
      switchOff: '已关闭',
      toggleFailed: (reason: string): string => `切换失败：${reason}`,
    },
  },
};
