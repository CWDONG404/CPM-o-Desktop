/**
 * 「拉取原生配方」弹窗文案（设置 › 语音模型卡片右上角 / 安装引导的语音模型一步）。
 * 失败文案按服务端失败码出（服务端 message / nextStep 是中文兜底，界面优先用这里的本地化版本）。
 */

/** 失败文案的参数（kind = 来源类型，内置 url / deployment，适配器可扩展）。 */
export interface RecipeFailureText {
  kind: string;
  host: string;
  status: string;
  seconds: number;
  megabytes: number;
  url: string;
  endpoint: string;
  target: string;
  /** url 来源的推荐地址（首页静态目录）；**缺省为空串**——本发行没有在线推荐目录时文案不能把它拼进去。 */
  suggestedUrl: string;
  /** 证书类失败的原文是自签（self-signed / SELF_SIGNED；与 core certificateHint 同口径）：tls 下一步据此说「这是自签证书」。 */
  selfSigned: boolean;
}

/**
 * 「换一个来源」的统一指路：指向随包内置目录那条来源（core 的 builtin 适配器，不联网、永远在）。
 * 以前这几处写的是「改选自定义 URL，填一个能访问的地址」或笼统的「改选一个已注册的来源」——
 * 本发行缺省没有在线推荐目录，那等于让用户去填一个我们自己也说不出填什么的框。
 */
const BUILTIN_FALLBACK = '改选「随包内置示例配方」，先用应用自带的那一份';

export const o5Recipe = {
  button: '拉取原生配方',
  modalTitle: '拉取原生配方',
  intro: '先选来源，再选配方；预览新旧值后按组勾选写入。写入后可在「版本历史」回滚。',
  sourceLabel: '配方来源',
  recipeLabel: '配方',
  /** 类型标签（按 type 查；查不到的类型由界面原样显示类型串）。 */
  sourceTypes: { url: 'URL', deployment: '部署自报', builtin: '随包内置' },
  /** 内置来源的名字（按来源编号查；名字没改过时按语言显示，适配器自带的来源按配置里的名字原样显示）。 */
  builtinSources: { deployment: '语音模型部署自报', 'custom-url': '自定义 URL（JSON）', builtin: '随包内置示例配方' },
  noSources: '没有启用的配方来源：到「语音模型」高级设置的「原生配方来源」里至少打开一个。',
  loadingSources: '正在读取配方来源…',
  urlLabel: '目录地址',
  urlPlaceholder: 'https://…/catalog.json',
  useSuggested: '填入首页目录',
  pull: '拉取',
  repull: '重新拉取',
  pulling: '正在拉取…',
  defaultTag: '默认',
  location: (where: string): string => `读取位置：${where}`,
  skippedEntries: (n: number): string => `目录里有 ${n} 条被跳过`,
  notes: '备注',
  groups: { o5: 'MiniCPM-o 5.5 配方', prompts: '提示词', router: '路由器', other: '不在可写范围' },
  groupHints: {
    o5: '壳文本、参考音频、checkpoint、unit 策略与能力开关',
    prompts: '前台任务提示词、委派纪律、后台系统提示词',
    router: '委派路由器（可选，默认不勾）。判定端点与任务模型端点同源时沿用任务模型的密钥；不同源要在「委派路由器」里另填判定模型的 API Key，否则按规则判',
    other: '这些字段配方无权写入，只列出来供核对',
  },
  groupCounts: (write: number, total: number): string => (write > 0 ? `${write} 项将写入 / 共 ${total} 项` : `无需写入 / 共 ${total} 项`),
  columns: { field: '字段', current: '当前值', next: '配方值', status: '处理' },
  status: { write: '将写入', same: '不变', 'locked-file': '配置文件锁定', rejected: '拒绝写入' },
  rejectReasons: {
    'bad-path': '键不是「命名空间.键」格式',
    'out-of-scope': '配方只能写 MiniCPM-o 5.5 配方 / 提示词 / 路由器三组',
    'unknown-key': '当前版本没有这个配置项（可能要更新 CPM-o Desktop）',
    'not-allowed': '端点、凭据和来源设置不允许由配方写入',
    secret: '配方里不能带密钥',
    locked: '训练锁定项，只读',
    invalid: '值不合法',
  },
  lockedFile: (file: string): string => `由配置文件 ${file} 提供（配置文件优先于设置页），不覆盖`,
  emptyValue: '（空）',
  expand: '展开',
  collapse: '收起',
  previewOnly: '只是预览：勾选分组后点「确认写入」才会改设置',
  /** 一键「应用推荐配方」打开时（设置 › 模型与端点，「使用」一个协议变了又没存全配方的条目之后）：label = 条目名，dialect = 条目协议。 */
  preferIntro: (label: string, dialect: string): string => `已按「${label}」（${dialect}）预选匹配的推荐配方，可在下拉里换`,
  preferNoMatch: (dialect: string): string => `这个来源里没有 ${dialect} 协议的配方，下拉里是其它协议的，写入前请核对`,
  /** 勾选框：写入后把配方项记回条目（默认勾上；只在勾了 MiniCPM-o 5.5 配方组、配方协议与条目一致时出）。 */
  rememberToEntry: (label: string): string => `同时记到「${label}」：以后「使用」它会自动恢复壳文本、参考音频、unit 策略等配方项`,
  confirm: (n: number): string => (n > 0 ? `确认写入（${n} 项）` : '没有要写入的字段'),
  applied: (summary: string): string => `已写入：${summary}（可在「版本历史」回滚）`,
  appliedPart: (label: string, version: number): string => `${label} v${version}`,
  refreshedAfterChange: '配方在预览之后有更新，已重新拉取，请确认新的预览后再写入',
  failureTitle: (source: string, step: string): string => `「${source}」${step}失败`,
  nextStep: (text: string): string => `下一步：${text}`,
  technicalDetail: (text: string): string => `技术细节：${text}`,
  steps: { prepare: '读取前检查', connect: '连接来源', read: '读取配方', validate: '校验配方', apply: '写入设置' },
  failures: {
    'source-unknown': (): string => '这个配方来源现在不可用（可能已被关闭、删除，或这台机器上没有读它所需的来源适配器）',
    'missing-url': (): string => '还没填配方目录地址',
    'missing-endpoint': (): string => '还没填「模型端点」，不知道去哪个部署拉配方',
    'invalid-config': (p: RecipeFailureText): string =>
      p.kind === 'url' ? `目录地址不合法：${p.url}（只支持 http / https）` : p.kind === 'deployment' ? `模型端点不是合法地址：${p.endpoint}` : '这个来源的设置不完整或不合法',
    unreachable: (p: RecipeFailureText): string =>
      p.kind === 'deployment' ? `连不上部署（${p.host}）` : `连不上 ${p.host}`,
    timeout: (p: RecipeFailureText): string =>
      `${p.host} ${p.seconds} 秒内没有响应`,
    tls: (p: RecipeFailureText): string => `${p.host} 的证书校验没通过`,
    auth: (): string => '这个地址要求登录（HTTP 401）',
    forbidden: (): string => '这个地址拒绝访问（HTTP 403）',
    'not-open': (p: RecipeFailureText): string => `这份配方目录（${p.target}）还没开放免密钥读取`,
    'not-found': (): string => '这个地址上没有文件（HTTP 404）',
    'http-status': (p: RecipeFailureText): string => `${p.host} 返回了 HTTP ${p.status}`,
    'too-large': (p: RecipeFailureText): string => `返回内容太大（超过 ${p.megabytes} MB），不像配方目录`,
    'not-json': (): string => '返回的不是 JSON（可能是登录页或错误页）',
    'bad-response': (): string => '目录 JSON 的结构不对',
    empty: (): string => '目录里没有任何配方',
    'invalid-catalog': (): string => '配方目录格式不对',
    'no-native-recipe': (p: RecipeFailureText): string =>
      `部署没有提供原生配方接口（agent_tools_v2 ${p.status !== '' ? `返回 HTTP ${p.status}` : '读不到'}）`,
    'recipe-not-found': (): string => '来源里已经没有这份配方',
    changed: (): string => '配方在预览之后有更新',
    'nothing-to-write': (): string => '勾选的分组里没有需要写入的字段',
    'write-failed': (): string => '写入设置时出错',
  },
  nextSteps: {
    'source-unknown': (): string => '换一个来源；这条是本机装不了的来源类型时，可以在列表里关掉它',
    // 推荐目录地址为空（本发行没有在线目录）时不拼那半句括号，改指随包内置目录——别留一个填不出内容的框
    'missing-url': (p: RecipeFailureText): string =>
      p.suggestedUrl !== ''
        ? `填入配方目录 JSON 的地址后再拉取（公司网络可用首页目录 ${p.suggestedUrl}）`
        : `填入配方目录 JSON 的地址后再拉取；没有现成的目录地址就${BUILTIN_FALLBACK}`,
    'missing-endpoint': (): string => `先在本页填好「模型端点」；或${BUILTIN_FALLBACK}`,
    'invalid-config': (p: RecipeFailureText): string =>
      p.kind === 'url' ? '检查地址拼写（以 https:// 或 http:// 开头）' : p.kind === 'deployment' ? '先改正本页的「模型端点」' : '在「语音模型」高级设置的「原生配方来源」里改正这一项',
    unreachable: (p: RecipeFailureText): string =>
      p.kind === 'deployment'
          ? `先点「测试连接」确认部署在线、地址正确（内网部署需连 VPN）；连得上仍拉不到时${BUILTIN_FALLBACK}`
          : '检查地址和网络（内网地址需要公司网络或 VPN）后重试',
    timeout: (p: RecipeFailureText): string =>
      p.kind === 'deployment'
          ? `先点「测试连接」确认部署在线、地址正确（内网部署需连 VPN）；连得上仍拉不到时${BUILTIN_FALLBACK}`
          : '检查地址和网络（内网地址需要公司网络或 VPN）后重试',
    tls: (p: RecipeFailureText): string =>
      p.kind === 'deployment'
        ? `${p.selfSigned ? '这是自签证书' : '自签或内网 CA 证书'}：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>；改好后重新拉取`
        : '检查电脑时间和公司根证书；内网自签证书可在启动时配 NODE_EXTRA_CA_CERTS',
    auth: (p: RecipeFailureText): string =>
      '换一个不需要登录的目录地址',
    forbidden: (): string => '换一个公开可读的目录地址',
    'not-open': (): string =>
      '请联系这份目录的维护者把它开放为免密钥读取；或改选「自定义 URL（JSON）」',
    'not-found': (): string => `检查地址拼写；或${BUILTIN_FALLBACK}`,
    'http-status': (): string => '检查地址后稍后重试',
    'too-large': (p: RecipeFailureText): string =>
      '确认地址指向配方目录 JSON 文件（形如 {"version":1,"recipes":[…]}）',
    'not-json': (p: RecipeFailureText): string =>
      '确认地址指向配方目录 JSON 文件（形如 {"version":1,"recipes":[…]}）',
    'bad-response': (p: RecipeFailureText): string =>
      '确认地址指向配方目录 JSON 文件（形如 {"version":1,"recipes":[…]}）',
    empty: (): string => '联系目录维护者补上配方',
    'invalid-catalog': (): string => '联系目录维护者按配方目录的格式修正',
    'no-native-recipe': (): string =>
      `请${BUILTIN_FALLBACK}；或向模型侧索要这个部署的配方（TTS Prompt 音频路径、System 参考音频路径、System Segments、Checkpoint Profile ID、FC Unit Policy）`,
    'recipe-not-found': (): string => '重新拉取，确认新的预览后再写入',
    changed: (): string => '重新拉取，确认新的预览后再写入',
    'nothing-to-write': (): string => '勾选其他分组；或者这份配方已经在用了',
    'write-failed': (): string => '把报错发给维护者；已写入的部分可以在设置页「版本历史」回滚',
  },
  deployment: {
    title: '部署自报信息（仅供核对，不写入）',
    taskPrompt: '部署默认任务提示词',
    toolSurface: '工具面：',
    notReported: '（未报）',
    delegation: '委派分布推断（据工具面；仅建议）',
    fcBoard: 'fc_board 自报（FC profile 与 unit 预算）',
    /** semantic-v4 部署：GET <端点>/v1/info 原样 JSON（摘要已在上方说明行）。 */
    v4Info: 'v4 部署 /v1/info 自报（原样）',
  },
};
