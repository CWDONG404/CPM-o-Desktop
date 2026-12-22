/**
 * 「画布」页文案（zh-CN 基准）：模板库画廊 / 模板详情 / 新建编辑弹窗 / 直接运行，外加官方内置模板的展示用名字与示例标签。
 *
 * official 一节是**展示层**的翻译源，不是数据：库里存的官方模板（tpl_official_*）永远是出厂中文原文，
 * 画布页只在渲染时按 pages/canvasOfficial.ts 的口径替换「还是出厂原样」的那部分（名字逐字相同才换，
 * 示例标签逐字相同才换），编辑弹窗拿到的始终是原始记录。因此 zh-CN 这份必须与
 * packages/core/src/plugins/canvas/official-templates.ts 的种子逐字一致（test/canvas-i18n.test.ts 钉住）。
 * 键名按 区块.用途 命名，带参数写函数；其它语言文件结构必须与之一致（TS 类型强制）。
 */
export const canvas = {
  title: '画布',
  description: '画布的模板库：收藏与手建的可复用画布，点卡看代码、编辑、直接运行',
  /** 副标题帮助 tooltip：模板从哪来、后台模型怎么用 tpl:<id> 复现。 */
  refHint:
    '对话里点画布上的 ★ 收藏、或在这里新建的画布都存成模板。后台模型调 show_canvas 时把 template 填成 tpl:<模板 id>、data 照数据示例的形状，就能复现同款画布；每个模板的口令在详情页可复制。',
  refHintAria: '模板怎么被后台复用',
  filters: { all: '全部', official: '官方', ready: '可直接运行', data: '需要数据' },
  newTemplate: '新建模板',
  moreAria: '更多',
  restore: '恢复官方模板',
  restoreConfirm: {
    title: '恢复官方模板？',
    body: '被删的补回来，改过的覆盖回官方版；你自建的模板不受影响。',
    ok: '恢复',
    cancel: '算了',
  },
  restored: (n: number): string => `已恢复 ${n} 个官方模板`,
  restoreFailed: (reason: string): string => `恢复失败：${reason}`,
  removeConfirm: {
    title: (name: string): string => `删除模板「${name}」？`,
    /** 官方模板的说明（删了能找回）。 */
    officialBody: '官方模板删了可以用页头「更多 › 恢复官方模板」找回。',
    body: '删除后不可恢复。',
    ok: '删除',
    cancel: '留着',
  },
  removed: (name: string): string => `已删除模板「${name}」`,
  removeFailed: (reason: string): string => `删除失败：${reason}`,
  empty: {
    description: '还没有画布模板——恢复一套官方模板起手，或在对话里点画布上的 ★ 收藏。',
    filtered: '该筛选下没有模板',
  },
  badges: { official: '官方', noData: '免数据' },
  /** 模板类型（画廊副标题 / 详情标签 / 编辑弹窗的类型下拉）。 */
  kinds: {
    custom: '自定义页（HTML/CSS/JS）',
    selection: '预设 · 选择',
    bar: '预设 · 柱状图',
    pie: '预设 · 饼状图',
    line: '预设 · 折线图',
  },
  card: {
    usage: (n: number): string => `用过 ${n} 次`,
    runReady: '直接运行（免数据）',
    runData: '按数据示例试运行',
    runAria: (name: string): string => `直接运行 ${name}`,
  },
  /** 「直接运行」弹窗（本地临时渲染）。 */
  run: {
    modeReady: '试运行 · 自足画板（免数据）',
    modeData: '试运行 · 按数据示例',
    again: '重新运行',
    event: (event: string): string => `画布事件（试运行只在本地显示，不回后台）：${event}`,
    idle: '试运行为本地临时渲染：不建会话画布、交互事件不回后台。',
  },
  detail: {
    back: '返回',
    run: '直接运行',
    runReady: '直接运行（自足画板，无需数据）',
    runData: '按数据示例试运行',
    edit: '编辑',
    remove: '删除模板',
    usage: (n: number): string => `用过 ${n} 次`,
    updated: (time: string): string => `更新 ${time}`,
    command: '后台复现口令',
    commandReady: '免数据，不用传 data',
    commandData: 'data 照数据示例的形状填',
    noData: '数据示例：无（免数据画板，内容全在代码里）',
    dataExample: '数据示例（JSON）',
    html: (chars: number): string => `HTML（${chars} 字符）`,
    css: 'CSS',
    js: 'JS',
    presetNote: '预设模板由内置渲染器绘制（无自定义代码）；改数据示例即可改「直接运行」的试跑内容。',
  },
  editor: {
    titleNew: '新建画布模板',
    titleEdit: (id: string): string => `编辑模板 · ${id}`,
    create: '创建',
    save: '保存',
    cancel: '取消',
    officialNote: '这是官方模板：可以随便改，页头「更多 › 恢复官方模板」随时能覆盖回出厂版。',
    namePlaceholder: '模板名',
    kindLocked: '模板类型不可改（换类型请新建）',
    /** 自定义页的接口说明；CANVAS.data / onData / emit / height 是接口名，各语言原样保留（渲染时按等宽样式标出）。 */
    customHint:
      '代码只从沙盒运行时 CANVAS.data 读数据（onData 收更新、emit 上报、height 调高）；自足画板（教学演示等）可完全不用数据，把「数据示例」留空即可，模板库里就能直接点开用。',
    htmlPlaceholder: 'HTML',
    cssPlaceholder: 'CSS（可空）',
    jsPlaceholder: 'JS（可空；也可写进 HTML 的 <script>）',
    dataHint: '数据示例（JSON，可空）：给后台模型当形状提示，也用于「直接运行」的试跑数据。',
    dataPlaceholderCustom: '留空 = 免数据画板（可直接点开使用）',
    dataPlaceholderPreset: '预设模板的数据形状，如 {"points":[{"label":"A","value":1}]}',
    nameRequired: '给模板起个名字',
    badJson: '数据示例不是合法 JSON（留空=免数据画板）',
    created: '模板已创建',
    saved: '模板已保存',
    /** 新建自定义页时预填的骨架：只有里面的人话跟语言走，接口调用一字不动。 */
    skeletonGreeting: '你好，画布',
    skeletonNoteData: '数据经 CANVAS.data / CANVAS.onData(cb) 进来（免数据画板可不用）；',
    skeletonNoteApi: "CANVAS.emit('submit', 结果) 上报并定格；CANVAS.height(px) 调高度。",
  },
  /** 官方内置模板（tpl_official_*）的展示层翻译源：zh-CN 这份即出厂原文，必须与 core 的种子逐字一致。 */
  official: {
    names: { bar: '柱状图', pie: '饼状图', line: '折线图', selection: '选择卡', sine: '正弦波演示' },
    /** 示例数据里的演示标签（按逐字相同匹配替换；用户改过的标签原样保留）。 */
    samples: {
      bar: { jan: '一月', feb: '二月', mar: '三月', apr: '四月', seriesA: '系列甲', seriesB: '系列乙' },
      pie: { a: '甲', b: '乙', c: '丙', other: '其他' },
      line: { mon: '周一', tue: '周二', wed: '周三', thu: '周四', fri: '周五' },
      selection: { optionA: '方案 A', optionB: '方案 B', hint: '一句话说明' },
      /** 正弦波演示的两个滑块标签（写在自定义页 HTML 里，按文本替换）。 */
      sine: { frequency: '频率', amplitude: '振幅' },
    },
  },
};
