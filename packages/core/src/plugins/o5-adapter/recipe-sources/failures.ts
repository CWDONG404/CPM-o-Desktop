/**
 * 失败 → 给不懂代码的同学看的一句话 + 下一步（中文兜底文案；界面按 code 出六语版本）。
 *
 * 口径：先说哪个来源、哪一步，再说出了什么事，最后说下一步怎么办；技术细节（HTTP 码、服务端原始报错）
 * 放 params.detail 原样附后，不让它挡在人话前面。
 */
import type { O5RecipeFailure, O5RecipeFailureCode, O5RecipeFailureStep, O5RecipeSourceType } from '@cpmo/protocol';

/**
 * url 来源的推荐目录地址：默认留空＝不推荐任何地址（不内置配方目录站点，也不硬编码兜底 URL）。
 * 发行方要给用户一个现成的**在线**目录，在这里填自己的静态 JSON 地址即可；留空时界面不出推荐、文案也不提它
 * （留空那一支改为指向「随包内置示例配方」——那条来源随应用分发、不联网、永远可用，见 ./builtin）。
 */
export const HOMEPAGE_RECIPE_CATALOG_URL = '';

const STEP_LABELS: Record<O5RecipeFailureStep, string> = {
  prepare: '读取前检查',
  connect: '连接来源',
  read: '读取配方',
  validate: '校验配方',
  apply: '写入设置',
};

export interface FailureInput {
  code: O5RecipeFailureCode;
  step: O5RecipeFailureStep;
  sourceLabel: string;
  sourceType: O5RecipeSourceType;
  params?: O5RecipeFailure['params'];
  /** 配置中心类来源：读取的位置（应用 / 环境 / 命名空间），报 403 / 404 时点名。 */
  target?: string;
  /**
   * 自带来源的适配器可以给出自己的文案（内置两种来源不用）：
   * what = 「出了什么事」那一句（仍会套上来源与步骤前缀、附 detail），nextStep = 整句「下一步怎么办」。
   */
  what?: string;
  nextStep?: string;
}

const MB = 1024 * 1024;
const MS_PER_SECOND = 1000;

/**
 * 证书问题的下一步：指到具体位置——端点编辑器里每条端点自带的勾选框（「保存并使用」才写进运行键）、
 * 分区标题行「高级设置」里的同名运行键开关，或让 Node 信任这张 CA。不嵌套括号（两处调用方外面还套一层括号）。
 */
const TLS_CERT_STEPS =
  '在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，勾选「跳过 TLS 证书校验」后「保存并使用」，' +
  '或打开分区「高级设置」里的同名开关；不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>';

/** 原因原文是不是证书校验没通过（Node 的证书类错误原文都带 certificate；自签另带 self-signed / SELF_SIGNED 错误码）。 */
export function isCertificateFailure(reason: string): boolean {
  return /certificate|self[-_ ]?signed/i.test(reason);
}

/**
 * 证书校验没通过时的统一指路（10-13 用户实测：旧提示只说「高级设置打开…」，开关藏在分区标题行的二级弹窗里，找不到）。
 * 测试连接（o5-adapter checkConnection）、部署配方拉取（v4 /v1/info 与「语音模型部署自报」来源）、会话连接失败
 * （interaction-bridge）三处共用这一句。原文是自签时直说「这是自签证书」；内网 CA / 过期 / 域名不符
 * 等其余证书问题不下这个结论，下一步相同（跳过校验对它们同样有效）。
 */
export function certificateHint(reason = ''): string {
  return `${/self[-_ ]?signed/i.test(reason) ? '这是自签证书' : '自签或内网 CA 证书'}：${TLS_CERT_STEPS}`;
}

function hostOf(input: FailureInput): string {
  return input.params?.host ?? '';
}

/** 一句话说清出了什么事（不含来源与步骤前缀）。 */
function whatHappened(input: FailureInput): string {
  const { code, sourceType, params } = input;
  const host = hostOf(input);
  const seconds = Math.round((params?.timeoutMs ?? 0) / MS_PER_SECOND);
  switch (code) {
    case 'source-unknown':
      return '这个配方来源现在不可用（可能已被关闭、删除，或这台机器上没有读它所需的来源适配器）';
    case 'missing-url':
      return '还没填配方目录地址';
    case 'missing-endpoint':
      return '还没填「模型端点」，不知道去哪个部署拉配方';
    case 'invalid-config':
      if (sourceType === 'url') return `目录地址不合法：${params?.url ?? ''}（只支持 http / https）`;
      return `模型端点不是合法地址：${params?.endpoint ?? ''}`;
    case 'unreachable':
      if (sourceType === 'deployment') return `连不上部署（${host}）`;
      return `连不上 ${host}`;
    case 'timeout':
      if (sourceType === 'deployment') return `部署（${host}）${seconds} 秒内没有响应`;
      return `${host} ${seconds} 秒内没有响应`;
    case 'tls':
      return `${host} 的证书校验没通过`;
    case 'auth':
      return '这个地址要求登录（HTTP 401）';
    case 'forbidden':
      return '这个地址拒绝访问（HTTP 403）';
    case 'not-open':
      return `这份配方目录（${input.target ?? ''}）还没开放免密钥读取`;
    case 'not-found':
      return '这个地址上没有文件（HTTP 404）';
    case 'http-status':
      return `${host} 返回了 HTTP ${params?.status ?? ''}`;
    case 'too-large':
      return `返回内容太大（超过 ${Math.round((params?.maxBytes ?? 0) / MB)} MB），不像配方目录`;
    case 'not-json':
      return '返回的不是 JSON（可能是登录页或错误页）';
    case 'bad-response':
      if (sourceType === 'deployment') return '部署自报面的返回结构不认识';
      return '目录 JSON 的结构不对';
    case 'empty':
      return '目录里没有任何配方';
    case 'invalid-catalog':
      return '配方目录格式不对';
    case 'no-native-recipe':
      return `部署没有提供原生配方接口（agent_tools_v2 ${params?.status !== undefined ? `返回 HTTP ${params.status}` : '读不到'}）`;
    case 'recipe-not-found':
      return '来源里已经没有这份配方';
    case 'changed':
      return '配方在预览之后有更新';
    case 'nothing-to-write':
      return '勾选的分组里没有需要写入的字段';
    case 'write-failed':
      return '写入设置时出错';
  }
}

/** 下一步怎么办。 */
function nextStepOf(input: FailureInput): string {
  const { code, sourceType } = input;
  const deployment = sourceType === 'deployment';
  /*
   * 换一个来源：先指「随包内置示例配方」——它随应用分发、不联网、永远可用（见 ./builtin），
   * 所以这是唯一一条「照着做一定有东西可选」的指路。再提自定义 URL 作为次选。
   * 刻意不再只说「改选自定义 URL，填一个能访问的地址」：缺省没有内置推荐目录（见下面的 catalogHint），
   * 那句话等于让用户去填一个我们自己也说不出填什么的框。
   */
  const switchSource = '请改选「随包内置示例配方」，先用应用自带的那一份；有自己的配方目录就改选「自定义 URL（JSON）」填它的地址';
  const catalogHint =
    HOMEPAGE_RECIPE_CATALOG_URL !== ''
      ? `（可用推荐目录 ${HOMEPAGE_RECIPE_CATALOG_URL}）`
      : '；没有现成的目录地址就改选「随包内置示例配方」，先用应用自带的那一份';
  const checkDeploymentEndpoint = '确认「模型端点」指向语音模型部署、端点名拼写正确（Realtime API v4 部署形如 wss://<主机>/e/<端点名>/v1/realtime）';
  switch (code) {
    case 'source-unknown':
      return '换一个来源；这条是本机装不了的来源类型时，可以在列表里关掉它';
    case 'missing-url':
      return `填入配方目录 JSON 的地址后再拉取${catalogHint}`;
    case 'missing-endpoint':
      return `先在本页填好「模型端点」；或${switchSource.slice(1)}`;
    case 'invalid-config':
      if (sourceType === 'url') return '检查地址拼写（以 https:// 或 http:// 开头）';
      if (deployment) return '先改正本页的「模型端点」';
      return '在「语音模型」高级设置的「原生配方来源」里改正这一项';
    case 'unreachable':
    case 'timeout':
      if (deployment) return `先点「测试连接」确认部署在线、地址正确（自建部署可能需要连 VPN）；连得上仍拉不到时${switchSource.slice(1)}`;
      return '检查地址和网络（内网地址需要先连上对应网络）后重试';
    case 'tls':
      // 部署自报读的是运行键 o5-adapter.tlsInsecureSkipVerify（同会话连接）；目录 URL 不走这个开关
      if (deployment) return `${certificateHint(input.params?.detail)}；改好后重新拉取`;
      return '检查电脑时间与根证书；自签证书可在启动时配 NODE_EXTRA_CA_CERTS';
    // 401 / 403 的「去清空或重配访问密钥」那条补救路径**刻意不写在这里**：内置的两种来源
    // （url / deployment）根本不发密钥，对它们说「检查密钥」是误导。有密钥概念的适配器用
    // FailureInput 的 what / nextStep 覆盖位自带这句（它才知道密钥叫什么、填在哪一项里）。
    case 'auth':
      return '换一个不需要登录的目录地址';
    case 'forbidden':
      return '换一个公开可读的目录地址';
    case 'not-open':
      return '请联系这份目录的维护者把它开放为免密钥读取；或改选「自定义 URL（JSON）」';
    case 'not-found':
      return `检查地址拼写；或${switchSource.slice(1)}`;
    case 'http-status':
      if (deployment) return `${checkDeploymentEndpoint}；拉不到时${switchSource.slice(1)}`;
      return '检查地址后稍后重试';
    case 'too-large':
    case 'not-json':
    case 'bad-response':
      if (deployment) return `${checkDeploymentEndpoint}；拉不到时${switchSource.slice(1)}`;
      return '确认地址指向配方目录 JSON 文件（形如 {"version":1,"recipes":[…]}）';
    case 'empty':
      return '联系目录维护者补上配方';
    case 'invalid-catalog':
      return '联系目录维护者按配方目录的 JSON 结构修正（version + recipes 两个字段）';
    case 'no-native-recipe':
      return (
        `${switchSource}；或向模型侧索要这个部署的配方（TTS Prompt 音频路径、System 参考音频路径、` +
        'System Segments、Checkpoint Profile ID、FC Unit Policy）'
      );
    case 'recipe-not-found':
    case 'changed':
      return '重新拉取，确认新的预览后再写入';
    case 'nothing-to-write':
      return '勾选其他分组；或者这份配方已经在用了';
    case 'write-failed':
      return '把报错发给维护者；已写入的部分可以在设置页「版本历史」回滚';
  }
}

export function recipeFailure(input: FailureInput): O5RecipeFailure {
  const detail = input.params?.detail;
  const params = input.target !== undefined ? { ...input.params, target: input.target } : input.params;
  const what = input.what ?? whatHappened(input);
  const message = `「${input.sourceLabel}」${STEP_LABELS[input.step]}失败：${what}${detail !== undefined && detail !== '' ? `（${detail}）` : ''}`;
  return {
    code: input.code,
    step: input.step,
    message,
    nextStep: input.nextStep ?? nextStepOf(input),
    ...(params !== undefined ? { params } : {}),
  };
}
