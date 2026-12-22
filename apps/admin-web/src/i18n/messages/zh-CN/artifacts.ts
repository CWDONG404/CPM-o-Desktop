/**
 * 「artifacts」面文案（zh-CN 基准）：成果页（pages/ArtifactsPage）。
 * 类别名走 memory.kinds（与记忆页 L2 共用），照片相关走 photos.artifacts，「打开任务页」走 replay.tasks.open。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const artifacts = {
  description: '后台做出来的东西与拍下的照片：工件、笔记、命令输出、照片，按天归档',
  searchPlaceholder: '全文 + 语义搜索',
  /** 类别筛选的「全部」档：`全部 12`。 */
  all: (n: number): string => `全部 ${n}`,
  empty: '还没有成果——在对话里让助手办点事试试。',
  emptyFiltered: '没有符合条件的成果。',
  /** 卡片底部的来源任务：`任务 task_7c41ab`。 */
  taskRef: (id: string): string => `任务 ${id}`,
  /** 命令输出详情末行：进程没有正常退出（有退出码时显示 `[exit 0 · 83 ms · local]`）。 */
  runNotExited: '[未正常退出]',
  resizeHandle: '拖拽调整详情栏宽度',
  closeDetail: '关闭详情',
  loadingBody: '正在取全文…',
  bodyUnavailable: '（全文取不到：可能已被清理或不在当前记忆空间，这里显示的是预览）',
};
