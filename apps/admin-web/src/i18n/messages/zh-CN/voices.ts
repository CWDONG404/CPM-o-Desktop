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
  /** 设置 › 音色 分组（音色库区块）。 */
  section: {
    title: '音色',
    intro: '语音模型说话用的声音。可以导入一段音频或现场录一段，做成自己的音色；会话开始时定下，换了从下一场会话开始生效。',
    /** 「音色」分组右侧说明栏的兜底（没有悬停条目时显示）。 */
    paneHelp: '音色是语音模型说话的声音，由会话开始时上传给模型的一段参考音频决定。只对 MiniCPM-o 5.5 semantic-v4 语音模型生效；semantic-v3、realtime-plain 和 GPT-Live 不用这里的音色。音色在会话开始时定下，改了从下一场会话开始生效。可以选一个预置音色，也可以导入一段音频或现场录一段，做成自己的音色。',
    importAction: '导入音频',
    recordAction: '录一段',
    presetsTitle: '预置音色',
    mineTitle: '我的音色',
    mineEmpty: '还没有自己的音色：导入一段音频或录一段，就能用你想要的声音说话。',
    loadFailed: (reason: string): string => `音色库加载失败：${reason}`,
    /** 当前运行协议不是 semantic-v4：Alert 标题 + 各协议一句原因。 */
    unavailableTitle: '当前语音模型用不了这里的音色',
    unavailableManage: '音色库照常可以试听、导入和管理。',
    locked: (file: string): string => `音色由配置文件 ${file} 指定，这里不能选用；要换请改配置文件后重启。音色库照常可以试听和管理。`,
    lockedNoFile: '音色由配置文件指定，这里不能选用；要换请改配置文件后重启。音色库照常可以试听和管理。',
    /** 服务端版本太旧，没有音色设置。 */
    coreMissing: '当前服务端版本还不支持切换音色，升级后可用。',
    /** 会话进行中且选中的 ≠ 本场会话用的。 */
    sessionHint: (current: string): string => `这场会话用的是「${current}」，新选的音色从下一场会话开始生效`,
  },
  /** 选用不可用的原因（按当前运行协议）。 */
  unavailable: {
    loading: '正在读取语音模型设置…',
    semanticV3: '当前语音模型是 semantic-v3：它的参考音频是部署服务器上的文件，这里的音色用不上；换成 semantic-v4 的模型后才能选用。',
    realtimePlain: '当前语音模型（realtime-plain）的音色由部署侧固定，这里的音色用不上。',
    gptLive: 'GPT-Live 用自己的音色名，在模型条目里设置。',
    other: (dialect: string): string => `当前语音模型（${dialect}）用不了这里的音色，只有 semantic-v4 的模型可以选用。`,
  },
  /** 音色卡片。 */
  card: {
    followDetail: '用模型条目自己的参考音频（原来的做法）',
    builtinTag: '随应用附带',
    /** 预置音色卡：「默认」小标签、性别 · 语种、来源与许可。 */
    defaultTag: '默认',
    gender: { female: '女声', male: '男声' },
    /** 说话语种（按 BCP 47 主语言；认不出的原样显示）。 */
    language: { zh: '中文', en: '英文' },
    /** `女声 · 中文`。 */
    presetMeta: (gender: string, language: string): string => `${gender} · ${language}`,
    /** `来源：AISHELL-3 (OpenSLR 93), speaker SSB0057`（来源是专有名词，各语言通用）。 */
    presetSource: (source: string): string => `来源：${source}`,
    source: {
      import: '导入',
      record: '录制',
    },
    /** `6.0 秒`。 */
    duration: (sec: number): string => `${sec.toFixed(1)} 秒`,
    play: '试听',
    stop: '停止',
    playFailed: '这段音频播放不了',
    use: '选用',
    inUse: '使用中',
    rename: '改名',
    renamePlaceholder: '新名字',
    delete: '删除',
    deleteConfirm: (name: string): string => `删除音色「${name}」？删除后不能恢复。`,
    deleteInUse: '正在使用，先换别的音色再删',
    builtinFixed: '随应用附带的音色不能改名或删除',
  },
  /** 操作结果 toast。 */
  toast: {
    selected: (name: string): string => `已选用「${name}」`,
    /** 会话进行中选用：本场不变，下一场生效。 */
    selectedNextSession: (name: string, current: string): string => `已选用「${name}」：这场会话仍用「${current}」，新选的音色从下一场会话开始生效`,
    selectFailed: (reason: string): string => `选用失败：${reason}`,
    renamed: (name: string): string => `已改名为「${name}」`,
    renameFailed: (reason: string): string => `改名失败：${reason}`,
    deleted: (name: string): string => `已删除「${name}」`,
    deleteFailed: (reason: string): string => `删除失败：${reason}`,
  },
  /** 导入 / 录制得到的待保存片段（两个弹窗共用）。 */
  draft: {
    processing: '正在处理…',
    /** `7.4 秒（已去掉首尾静音）`。 */
    ready: (sec: number): string => `${sec.toFixed(1)} 秒（已去掉首尾静音）`,
    nameLabel: '名字',
    namePlaceholder: '给这个音色起个名字',
    nameInvalid: (max: number): string => `名字不能为空，最多 ${max} 个字`,
    save: '保存到音色库',
    saved: (name: string): string => `已加入音色库：「${name}」`,
    duplicate: (name: string): string => `这段声音已经在音色库里了，叫「${name}」`,
    saveFailed: (reason: string): string => `保存失败：${reason}`,
    /** 没法提交给服务端处理的情况（服务端处理后的不合格原因原样展示，不在这里）。 */
    problem: {
      /** `这个文件有 15.3 MB，超过 12 MB：请截一段 6–10 秒的人声再导入`。 */
      tooLarge: (mb: number, max: number): string => `这个文件有 ${mb} MB，超过 ${max} MB：请截一段 6–10 秒的人声再导入`,
      checkFailed: (reason: string): string => `没能处理这段音频：${reason}`,
    },
  },
  /** 「导入音频」弹窗。 */
  importModal: {
    title: '导入音频',
    hint: '选一段只有一个人在说话、没有背景音乐的录音，6–10 秒最好；mp3、m4a、wav 等常见格式都可以。',
    pick: '选择音频文件',
    repick: '换一个文件',
  },
  /** 「录一段」弹窗。 */
  recordModal: {
    title: '录一段',
    scriptLead: '用平常说话的语气读下面这段：',
    script: '今天天气不错，我想出去走走。你最近在忙什么？有空的话我们一起喝杯咖啡吧。',
    tip: (min: number, max: number): string => `建议录 ${min}–${max} 秒，安静环境、正常语速`,
    start: '开始录音',
    stop: '停止',
    rerecord: '重录',
    /** `录音中 · 4 秒`。 */
    recording: (sec: number): string => `录音中 · ${sec} 秒`,
    autoStop: (max: number): string => `满 ${max} 秒自动停止`,
    level: '输入电平',
    /** 默认名字的前缀（后面接序号：我的声音 1）。 */
    defaultName: '我的声音',
    micDenied: '没有麦克风权限：请在系统的隐私设置里允许本应用使用麦克风（macOS：系统设置 › 隐私与安全性 › 麦克风；Windows：设置 › 隐私和安全性 › 麦克风），然后重试',
    micMissing: '没有找到麦克风：接上麦克风后重试',
    micFailed: (reason: string): string => `打不开麦克风：${reason}`,
    nothingCaptured: '没有录到声音：检查一下麦克风，然后重录',
    /** 录音中显示实际在用的麦克风。 */
    device: (label: string): string => `麦克风：${label}`,
    unsupported: '当前环境不支持录音',
  },
  /** 开始页「会话选项」里的「音色」一行（写的是全局设置）。 */
  start: {
    label: '音色',
    globalHint: '写的是全局设置，等于改 设置 › 音色',
    manage: '管理音色…',
    groupPresets: '预置音色',
    groupMine: '我的音色',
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
