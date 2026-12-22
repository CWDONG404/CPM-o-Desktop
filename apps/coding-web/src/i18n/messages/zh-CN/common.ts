/**
 * 通用文案（各页面共用的按钮 / 状态 / 时间单位）。基准语言 zh-CN；其它语言文件结构必须与之一致（TS 类型强制）。
 * 约定：带参数的文案写成函数；不要在这里放某个页面专有的句子（放对应 surface 文件）。
 */
export const common = {
  appName: 'CPM-o Coding',
  /** 全大写品牌徽标（蓝图风制图面用，如拓扑图纸右上角）；各语言同值。 */
  appNameUpper: 'CPM-O CODING',
  save: '保存',
  saveAndContinue: '保存并继续',
  cancel: '取消',
  close: '关闭',
  back: '上一步',
  next: '下一步',
  skip: '跳过',
  skipStep: '跳过这一步',
  later: '稍后再说',
  retry: '重试',
  refresh: '刷新',
  refreshNow: '立即刷新',
  loading: '加载中…',
  saving: '保存中…',
  checking: '检查中…',
  testConnection: '测试连接',
  history: '历史',
  details: '看详情',
  goSettings: '去设置',
  goEnable: '去开启',
  viewConfig: '看配置',
  learnMore: '了解更多',
  optional: '可选',
  required: '必需',
  default: '默认',
  enabled: '已启用',
  disabled: '已停用',
  unknown: '未知',
  none: '（空）',
  yes: '是',
  no: '否',
  copied: '已复制',
  /** 长文折叠：标题旁的字数（含括号）、展开 / 收起。 */
  charCount: (count: number): string => `（${count >= 1_000 ? `${(count / 1_000).toFixed(1)}k` : count} 字）`,
  expandAll: '展开全文',
  collapse: '收起',
  /** Markdown 里的图片只显示占位（不加载外链）。 */
  imagePlaceholder: (alt: string): string => `[图片${alt !== '' ? `：${alt}` : ''}]`,
  micLevel: '麦克风输入电平',
  mutedCaption: '静音中——仍在按秒发送静音帧，时钟不停',
  /** 可拖拽边界的把手 title 后缀。 */
  doubleClickReset: '双击恢复默认',
  /** 保存成功 toast：`已保存（版本 v3）`。 */
  savedVersion: (version: number): string => `已保存（版本 v${version}）`,
  nothingToSave: '没有需要保存的变更',
  saveFailed: (reason: string): string => `保存失败：${reason}`,
  loadFailed: (what: string): string => `${what}加载失败`,
  /** 就绪状态三色文案。 */
  status: {
    ok: '正常',
    warn: '待处理',
    fail: '未配置',
    off: '未开启',
    ready: '已就绪',
  },
  /** 时长：`3 秒` / `12 分钟` / `1 小时 5 分`。 */
  duration: {
    seconds: (n: number): string => `${n} 秒`,
    minutes: (n: number): string => `${n} 分钟`,
    hoursMinutes: (h: number, m: number): string => `${h} 小时 ${m} 分`,
  },
  /** 会话列表日期分组。 */
  day: {
    today: '今天',
    yesterday: '昨天',
  },
  /** 权限档位（开始页 / 设置 › 权限 / 引导偏好步共用；value 与 sessionPrefs.PermissionTier 对应）。 */
  permissionTiers: {
    cautious: { label: '谨慎', brief: '每步都问', detail: '每次调用工具、执行命令、发送消息都先问' },
    standard: { label: '标准', brief: '先问对外发送', detail: '只问会影响外部的：对外发送、改写文件、清单外命令' },
    handsOff: { label: '放手', brief: '不问', detail: '不问，全部自动做；每一步事后在轨迹里可查' },
    /** `标准档`。 */
    tierSuffix: (label: string): string => `${label}档`,
  },
  language: {
    label: '语言',
    auto: '跟随系统',
    /** `跟随系统（简体中文）`。 */
    autoResolved: (native: string): string => `跟随系统（${native}）`,
    hint: '界面语言；配置字段的长说明尚未全部翻译的语言会回落英文，服务端返回的原文（如体检说明）暂保持中文。',
  },
};
