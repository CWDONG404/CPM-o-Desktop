/**
 * 「photos」面文案（zh-CN 基准）：前台 take_photo 拍下的照片——拍好提示、对话流内联、成果页「照片」、快门倒计时覆盖层。
 * 分辨率（1920×1080）与文件名是数据格式，不进文案包。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const photos = {
  /** 类别名（成果页卡片标签 / 详情标签 / 对话流说明）。 */
  kind: '照片',
  /** 拍好之后持有窗口的提示（photo.taken）。 */
  takenToast: '拍好了，已存到「成果」',
  /** 图片替代文字（读屏）。 */
  alt: (time: string): string => `${time} 拍的照片`,
  /** 缩略图悬停说明。 */
  previewHint: '点击查看原图',
  /** 图片取不到（已删除 / 文件丢失）时的占位。 */
  missing: '照片已不在了',
  save: '保存',
  saveHint: '保存到本机「下载」文件夹',
  savedToast: (file: string): string => `已保存到「下载」：${file}`,
  saveFailed: (reason: string): string => `保存失败：${reason}`,
  delete: '删除',
  deleteConfirm: '删除这张照片？',
  deleteConfirmHint: '照片文件会一起删掉，删了找不回来。',
  deleteOk: '删除',
  deleteCancel: '取消',
  deletedToast: '照片已删除',
  deleteFailed: (reason: string): string => `删除失败：${reason}`,
  /** 成果页。 */
  artifacts: {
    /** 类别筛选（带张数）。 */
    filter: (n: number): string => `照片 ${n}`,
    /** 卡片 / 详情标题。 */
    title: (time: string): string => `${time} 的照片`,
    /** 详情里的事实行标签。 */
    resolution: '分辨率',
    size: '大小',
    takenAt: '拍摄时间',
    openSession: '打开所在会话',
  },
  /** 快门覆盖层（倒计时 / 闪光）。 */
  shutter: {
    /** 倒计时数字的读屏说明。 */
    countdownLabel: (seconds: number): string => `${seconds} 秒后拍照`,
  },
};
