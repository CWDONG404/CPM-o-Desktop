/**
 * 「readingCompanion」面文案（zh-CN 基准）：浏览器伴读面板——设置 › 浏览器伴读（主入口）与能力页「前台工具」顶部的伴读卡片共用
 * （「启用浏览器伴读」一个开关、半开提示与补全、连接状态、导出扩展、装扩展三步、后台三项可选开关、指路）。设计说明 docs/reading-companion.md §6。
 * - errors 按机器码（ReadingCompanionExportErrorCode 去掉 `reading_companion.` 前缀）全覆盖，类型上由 satisfies 强制；
 * - Chrome 界面上的按钮名照 Chrome 本身的中文界面写（「开发者模式」「加载已解压的扩展程序」）；
 * - 键名按用途命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
import type { ReadingCompanionErrorKey } from '../../../api/readingCompanion';

export const readingCompanion = {
  /** 功能名（能力页卡片标题；设置分组名另在 settings.sections.browser）。 */
  title: '浏览器伴读',
  /** 一句话介绍（能力页卡片标题下）。 */
  intro: '在你自己的 Chrome 网页上，语音模型边讲边高亮、分步导览；后台还能读长文、翻译、替你操作网页',
  /** 能力页卡片右上角：去设置里的同一块（端口、令牌也在那里）。 */
  openSettings: '在设置中打开',
  /** 「启用浏览器伴读」一个开关：同时写插件总开关与前台三个伴读工具的开关。 */
  enable: {
    label: '启用浏览器伴读',
    help: '一个开关打开两样：本机伴读服务（在 127.0.0.1 等 Chrome 扩展连入，令牌鉴权）和语音模型的三个伴读工具（page_read 读网页、page_highlight 高亮讲解、page_tour 分步导览）；关掉两样一起关。工具从下一场会话开始可用',
    on: '浏览器伴读已开启',
    off: '浏览器伴读已关闭',
    fixed: '已补全：伴读和语音模型的伴读工具都开着了',
    saveFailed: (reason: string): string => `保存失败：${reason}`,
  },
  /** 两项只开了一项（各自的开关在能力页也能单独改）。 */
  partial: {
    toolsOff: '伴读开着，但语音模型的伴读工具关着，暂时用不上',
    masterOff: '语音模型的伴读工具开着，但伴读没启用，调用只会回「未启用」',
    fix: '一起打开',
  },
  /** 连接状态行：主文案 + 一段弱化的补充。 */
  status: {
    /** 连接状态行的说明（悬停进右侧解释面板）。 */
    title: '连接状态',
    help: '本机伴读服务与 Chrome 扩展的连接。扩展装好后会自动连上；浏览器把扩展后台收起时会自动重连',
    loading: '正在读取连接状态…',
    off: '未启用',
    offDetail: '不监听任何端口',
    starting: '正在开启监听…',
    waiting: '等待扩展连入',
    waitingDetail: (port: number): string => `127.0.0.1:${port}`,
    connected: '已连接',
    version: (version: string): string => `v${version}`,
    reconnecting: '扩展正在重连',
    reconnectingDetail: '浏览器回收了扩展后台，通常几秒内自动回来',
    portInUse: (port: number): string => `端口 ${port} 被占用`,
    portInUseDetail: '每 30 秒自动重试',
    listenFailed: (port: number): string => `端口 ${port} 监听失败`,
    changePort: '换端口',
    unavailable: '服务端没有加载浏览器伴读',
    loadFailed: (reason: string): string => `读不到连接状态：${reason}`,
  },
  export: {
    button: '导出扩展',
    again: '重新导出',
    disabledHint: '先打开「启用浏览器伴读」',
    done: '扩展已导出',
    failed: (reason: string): string => `导出失败：${reason}`,
    copyPath: '复制路径',
    copied: '已复制',
    reloadHint: '扩展已装过的话，到 chrome://extensions 在它的卡片上点刷新按钮（⟳）即可生效',
  },
  /** 导出失败的机器码 → 一句话（全覆盖）。 */
  errors: {
    disabled: '浏览器伴读没启用，先打开再导出',
    export_failed: '没能把扩展写进下载目录',
    not_wired: '服务端没有加载浏览器伴读',
  } satisfies Record<ReadingCompanionErrorKey, string>,
  /** 装扩展三步（还没连上过时显示）。 */
  guide: {
    title: '装扩展（只需一次）',
    step1: (dir: string): string => `点「导出扩展」，写到下载目录的 ${dir} 文件夹`,
    copyUrl: '复制地址',
    step2Before: '在 Chrome 地址栏输入',
    step2After: '回车，打开右上角的「开发者模式」',
    step3: (dir: string): string => `点「加载已解压的扩展程序」，选刚导出的 ${dir} 文件夹`,
    reload: '以后重新导出，在扩展卡片上点刷新按钮（⟳）即可',
  },
  /** 后台（任务模型）的三项伴读能力：各自单独开，默认关；与能力页「后台工具」里浏览器伴读那一组是同一组开关。 */
  background: {
    title: '后台还能做（可选）',
    help: '交给后台任务模型的伴读能力，各自单独开、默认关；能力页「后台工具」里浏览器伴读那一组是同一组开关',
    read: { label: '读长文、备讲解剧本', help: '后台读当前网页的长文段落，并备好分步讲解的剧本，前台导览直接用它' },
    translate: { label: '翻译网页', meta: '正文会发给任务模型', help: '只在你明确要求翻译时用：把网页正文交给任务模型翻译，译文插在原文下面。正文会发给任务模型的端点（可能在云端）' },
    act: { label: '替我在网页上操作', meta: '操作前会弹授权卡', help: '点击、填写输入框、滚动到某处，以及列出 / 切换 / 打开标签页；每次操作前都会先弹授权卡问你' },
  },
  /** 设置分组底部的指路：逐个工具的开关在能力页。 */
  pointer: {
    tools: '逐个工具的开关在「能力」页',
  },
  /** 设置分组标题行的附注（悬停进右侧解释面板，接在分组说明后面）。 */
  advancedNote: '改了端口或令牌要重新导出扩展，再到 chrome://extensions 在它的卡片上点刷新按钮（⟳）。',
};
