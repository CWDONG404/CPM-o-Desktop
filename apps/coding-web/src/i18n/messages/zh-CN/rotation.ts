/**
 * 「rotation」面文案（zh-CN 基准）：会话切换与记忆延续——会话舱轻提示 / 对话页遮罩与「第 N 段」标签 / 切换 toast /
 * 设置里记忆方案下拉的显示名 / 诊断「前后台交互」页的状态卡与手动触发 / 回放页「切换记录」卡。
 * 口径：一代 = 一条语音连接，用户视角始终是同一个会话，界面只说「第 N 段」「延续记忆」，不出现内部阶段名与字段名。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const rotation = {
  toast: {
    switched: (generation: number): string => `已延续记忆（第 ${generation} 段）`,
    failed: (reason: string): string => (reason !== '' ? `切换失败，请重新连接（${reason}）` : '切换失败，请重新连接'),
    /** 中途启用视频的切换（trigger=media）：说「切换到视频会话」；失败不说「请重新连接」——请求被拒时连接还好好的。 */
    mediaSwitched: (generation: number): string => `已切换到视频会话（第 ${generation} 段）：之前的对话整理成记忆带过来了`,
    mediaFailed: (reason: string): string => (reason !== '' ? `没能切换到视频会话（${reason}）` : '没能切换到视频会话'),
  },
};
