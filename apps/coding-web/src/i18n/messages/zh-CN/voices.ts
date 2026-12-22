/**
 * 「voices」面文案（zh-CN 基准）：音色库——设置 › 音色 分组（卡片、导入音频 / 录一段两个弹窗）、
 * 开始页「音色」快捷选择、对话页的音色核对提示（模型服务没用选的音色 / 没确认）。
 * 界面上不出现技术词（文件摘要、编码、文件头这类）；随包音色一律叫「默认音色」（不显示服务端给的名字）。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致。
 */
export const voices = {
  /** 音色的称呼（卡片、下拉、提示共用）。 */
  names: {
    follow: '跟随模型设置',
    /** 配置里选的音色在库里找不到（已删 / 列表没到）。 */
    missing: '音色库里找不到的音色',
    /** 预置音色的名字（键 = preset.key；服务端给的中文名不直接显示）。 */
    presets: {
      'o5-signature': '默认 · 温柔女声',
      'zh-female-bright': '清亮女声',
      'zh-female-calm': '沉稳女声',
      'zh-male-young': '青年男声',
      'zh-male-deep': '低沉男声',
      'en-female': '英式女声',
      'en-male': '英式男声',
    },
  },
  /** 对话页 / toast：模型服务回报的音色与选的对不上（replaced）或没回报（unreported）。 */
  session: {
    /** actual = 服务端实际用的音色名（认不出来 = undefined）。 */
    replaced: (name: string, actual?: string): string =>
      `这个模型服务没有用你选的音色「${name}」，换成了${actual !== undefined ? `「${actual}」` : '服务端自己的音色'}。可能是服务端没有开放自定义音色：可以换一个模型服务，或在 设置 › 音色 改回默认音色。`,
    unreported: (name: string): string => `这个模型服务没有确认用的是哪个音色，选的「${name}」可能没有生效。`,
    openSettings: '音色设置',
  },
};
