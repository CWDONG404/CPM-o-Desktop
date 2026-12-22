/**
 * 「embedding」面文案（zh-CN 基准）：设置 › 大搜 / 安装引导 Embedding 步下方的本机 Embedding 模型卡。带参数的写函数。
 * 口径（用户拍板，2026-10）：embedding 默认走本机，但模型绝不自动下载——只有用户在这里点了「下载」才下；
 * 不下载也能用（记忆检索只走关键词全文匹配），不是错误，文案要如实、平和。切换方式 / 选中档位走上方表单，卡里不放切换按钮。
 */
export const embedding = {
  card: {
    title: '本机 Embedding 模型',
    intro:
      '记忆检索默认在本机算 Embedding：文本不出本机、不需要 Key。模型不会自动下载——要在这里点一下「下载」（默认档约 129MB，下载完自动生效）。不下载也能正常使用，只是记忆检索只走关键词全文匹配、不做语义召回。',
    loadFailed: '读取本机 Embedding 状态失败',
    /** 卡片头部的状态标签。 */
    state: {
      remote: '当前用外部端点',
      notDownloaded: '模型未下载',
      downloading: '下载中',
      downloadFailed: '下载失败',
      failed: '不可用',
      ready: '已就绪',
    },
    /** 主按钮：选中的是默认档（small）。 */
    downloadDefault: (mb: number): string => `下载默认模型（约 ${mb}MB）`,
    /** 主按钮：选中的是非默认档（large）。 */
    downloadSelected: (mb: number): string => `下载所选模型（约 ${mb}MB）`,
    retryDownload: '重试下载',
    skipHint: '不下载也能用：记忆检索只走关键词全文匹配。',
    remoteNote: '当前 Embedding 方式是外部端点：记忆文本会发给该端点向量化。要改回本机，在上方「Embedding 方式」里选「本机」即可；本机模型仍可在这里预先下载或删除。',
    downloadStarted: '已开始下载，完成后自动生效',
    removed: '模型已删除',
    models: '模型',
    inUse: '正在使用',
    selected: '已选中',
    installed: '已下载',
    notInstalled: '未下载',
    size: (mb: number): string => `${mb}MB`,
    dim: (n: number): string => `${n} 维`,
    resident: (mb: number): string => `加载后常驻约 ${mb}MB`,
    download: '下载',
    redownload: '重新下载',
    remove: '删除',
    removeConfirm: (label: string): string => `删除「${label}」？之后要用它做语义召回需要重新下载；删除后记忆检索退回关键词全文匹配。`,
    retry: '重试',
    progress: (receivedMb: number, totalMb: number, speedMb: string, source: string): string =>
      `${receivedMb}/${totalMb}MB${speedMb !== '' ? ` · ${speedMb}MB/s` : ''}${source !== '' ? ` · ${source}` : ''}`,
    verifying: '下载完成，正在校验 SHA256…',
    failed: (error: string): string => `下载失败：${error}`,
    engine: {
      title: '向量引擎：',
      idle: '未加载（不占内存，模型齐备后首次检索时自动加载）',
      loading: '加载中…',
      ready: '已加载',
      failed: (detail: string): string => `不可用：${detail}`,
      loadMs: (ms: number): string => `加载耗时 ${ms}ms`,
      lastEmbed: (ms: number): string => `最近一条向量化 ${ms}ms`,
    },
    vector: {
      on: '语义召回已生效：记忆检索 = 关键词全文 + 向量相似度融合。',
      off: '当前只走关键词全文匹配（没有向量召回）。',
    },
    dir: '模型目录：',
    source: '模型从 hf-mirror（Hugging Face 镜像）或 huggingface.co 公开源直接下载并校验 SHA256，不随安装包分发。',
  },
  /** 模型显示名（服务端回的是中文原文，按语言换掉）。 */
  modelNames: {
    'multilingual-e5-small': 'multilingual-e5-small int8（默认档）',
    'multilingual-e5-large': 'multilingual-e5-large q8',
  },
};
