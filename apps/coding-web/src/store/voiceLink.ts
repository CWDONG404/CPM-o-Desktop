/**
 * 语音模型链路状态判定（纯函数，无 React 依赖；useVoiceLink 与单测共用）。
 * 开始页 / 对话页 / 会话舱 / 侧栏共用一份判定，一处实现全站复用。
 *
 * 只有真实链路：状态只来自两处事实——
 * - /api/v1/config/o5-adapter 的 backendWsUrl / dialect（端点留空 = 未配置）；
 * - 当前会话的 session.state（active / error / errorKind，服务端给真实原因；errorKind=unconfigured 时可带 errorField = 出错的配置键；
 *   backendPhase = 语音模型侧还在排队或准备，排队时另带网关给的 queuePosition / queueLength / queueEstimatedWaitSeconds / queueTicketId）。
 * 未配置 → 「语音模型未配置 → 去设置」；带 errorField（端点填了、某一项用不了，如 v4 参考音频读不出来）→
 * 「参考音频不可用 / 语音模型配置有误：<原因> → 去设置（深链到该字段）」；连不上 / 被关闭 → 「连不上语音模型：<原因> → 重试 / 看详情」
 * （原因是证书校验没通过时「看详情」换成「去设置」，直达「跳过 TLS 证书校验」开关）；
 * WS 已连上但模型侧没就绪 → 仍是 connecting，措辞细分「排队中（第 N 位，共 M 人，预计约 X 分钟）」「模型准备中…」——
 * 网关没给的项不写，不猜、不补 0。会话建好、模型还在消化等建会话期间积压的上行（session.state.catchUp，服务端照报 preparing）
 * → 仍是「模型准备中…（还要约 N 秒）」；追帧保底到点仍没追上 → connected，措辞说「比实时慢约 N 秒，回应会延迟」。
 */
import type { SessionBackendPhase, SessionErrorKind, SessionStateMessage } from '@cpmo/protocol';
import type { ConnectingDetail } from '../pet/status';
import type { InteractionStatus } from './interactionSession';
import { STATUS_OK_FILL, STATUS_WARNING_FILL, TEXT_SECONDARY } from '../theme/tokens';
import { SOURCE_LOCALE, useLocaleStore } from '../i18n/locale';
import { getMessages, type Messages } from '../i18n/messages';
/** o5-adapter「跳过证书校验」字段（自签 / 内网 CA 时指路到它）。 */
const TLS_SKIP_FIELD = 'tlsInsecureSkipVerify';

/** 一段报错是不是证书校验没通过（与 core o5-adapter isCertificateFailure 同口径）。 */
function isTlsCertificateProblem(text: string | undefined): boolean {
  return text !== undefined && /certificate|self[-_ ]?signed|证书/i.test(text);
}

/** 当前界面语言的 voiceLink 措辞（纯函数里同步取；调用组件订阅了 useMessages 时随语言切换重算）。 */
function words(): Messages['shell']['voiceLink'] {
  return getMessages(useLocaleStore.getState().locale).shell.voiceLink;
}

/**
 * - loading：配置还没读到（或读不到）；
 * - unconfigured：端点留空，或服务端回 errorKind=unconfigured；
 * - ready：已配置，当前没有会话；
 * - connecting：会话建立中（交互连接已开、语音模型还没就绪；phase 细分网关排队 / 模型准备中）；
 * - connected：语音模型已连上（会话已建立）；
 * - failed：连不上 / 被关闭 / 通道被占用等（reason 为服务端给的真实原因）。
 */
export type VoiceLinkState = 'loading' | 'unconfigured' | 'ready' | 'connecting' | 'connected' | 'failed';

export interface VoiceLinkInfo {
  state: VoiceLinkState;
  /** o5-adapter.backendWsUrl 已配置（非空）。 */
  endpointConfigured: boolean;
  /** 端点描述（含协议）；未配置 / 读不到配置时为空串。 */
  target: string;
  /** failed / unconfigured 时服务端给的原因原文（session.state.error）。 */
  reason?: string;
  errorKind?: SessionErrorKind;
  /**
   * unconfigured 时服务端指明的出错配置键（session.state.errorField，`<命名空间>.<键>`，如 `o5-adapter.ttsPromptAudioPath`）：
   * 有 = 端点填了、但某一项配置用不了（v4 参考音频读不出来等）——措辞改说配置有误、「去设置」深链到该字段；缺省 = 端点没填。
   */
  errorField?: string;
  /** connecting 的细分：WS 已连上，语音模型侧还在网关排队（queued）/ 准备会话（preparing）。 */
  phase?: VoiceLinkPhase;
  /** phase=queued 时网关给的排队位置（从 1 数）。 */
  queuePosition?: number;
  switching?: boolean;
  /** phase=queued 时网关给的队列总长度（含本会话）。 */
  queueLength?: number;
  /** phase=queued 时网关估计还要等的秒数（0 = 网关估不出，措辞里不写）。 */
  queueEstimatedWaitSeconds?: number;
  /** phase=queued 时网关给的排队编号（状态条描述里显示，排障 / 对照网关队列用）。 */
  queueTicketId?: string;
  /**
   * 冷启动追帧（session.state.catchUp）：connecting/preparing 时 = 会话已建好、模型还在消化等建会话期间积压的上行
   * （units 秒音频，etaSeconds = 服务端估的剩余秒数，估不出不带）；connected 时只在 lagging（保底到点仍没追上 =
   * 后端比实时慢）时带。老服务端不带。
   */
  catchUp?: SessionCatchUp;
}

/** session.state.catchUp 的形状（冷启动追帧进度）。 */
export type SessionCatchUp = NonNullable<SessionStateMessage['catchUp']>;

/** 排队进度四项（只在 phase=queued 时有意义，网关给了哪项带哪项）。 */
type VoiceLinkQueueFields = Pick<VoiceLinkInfo, 'queuePosition' | 'queueLength' | 'queueEstimatedWaitSeconds' | 'queueTicketId'>;

/** connecting 的细分阶段（session.state.backendPhase 里尚未就绪的两档）。 */
export type VoiceLinkPhase = Extract<SessionBackendPhase, 'queued' | 'preparing'>;

/** 判定输入（纯数据；便于单测覆盖各状态）。 */
export interface VoiceLinkInput {
  /** o5-adapter 配置已读到。 */
  configLoaded: boolean;
  backendWsUrl: string;
  dialect: string;
  status: InteractionStatus;
  session: Pick<
    SessionStateMessage,
    | 'active'
    | 'error'
    | 'errorKind'
    | 'errorField'
    | 'backendPhase'
    | 'queuePosition'
    | 'queueLength'
    | 'queueEstimatedWaitSeconds'
    | 'queueTicketId'
    | 'switching'
    | 'catchUp'
  > | null;
}

/** 纯函数判定：配置（端点是否已填）+ 当前会话（session.state）→ 链路状态。 */
export function deriveVoiceLink(input: VoiceLinkInput): VoiceLinkInfo {
  const backendWsUrl = input.backendWsUrl.trim();
  const endpointConfigured = backendWsUrl !== '';
  const target = endpointConfigured ? `${backendWsUrl}${input.dialect !== '' ? words().dialect(input.dialect) : ''}` : '';
  const base = { endpointConfigured, target };
  const { status, session } = input;

  if (status === 'idle') {
    if (!input.configLoaded) return { ...base, state: 'loading' };
    return { ...base, state: endpointConfigured ? 'ready' : 'unconfigured' };
  }
  const reason = session?.error !== undefined && session.error !== '' ? session.error : undefined;
  if (session?.errorKind === 'unconfigured') {
    const errorField = session.errorField !== undefined && session.errorField !== '' ? session.errorField : undefined;
    return {
      ...base,
      state: 'unconfigured',
      ...(reason !== undefined ? { reason } : {}),
      errorKind: 'unconfigured',
      ...(errorField !== undefined ? { errorField } : {}),
    };
  }
  if (reason !== undefined) {
    return { ...base, state: 'failed', reason, ...(session?.errorKind !== undefined ? { errorKind: session.errorKind } : {}) };
  }
  if (status === 'connected' && session?.active === true) {
    // WS 已连上、语音模型侧还在排队 / 准备（session.created 之前）：仍算连接中，措辞细分；缺省（老服务端）= 已连接
    if (session.switching) return { ...base, state: 'connecting', phase: 'preparing', switching: true };
    const phase = session.backendPhase;
    // 冷启动追帧：会话已建好、模型还在消化积压——服务端照报 preparing（语音栏照旧禁着），措辞带进度
    if (phase === 'preparing') return { ...base, state: 'connecting', phase, ...(session.catchUp !== undefined ? { catchUp: session.catchUp } : {}) };
    if (phase === 'queued') return { ...base, state: 'connecting', phase, ...queueFieldsOf(session) };
    // 追帧保底到点仍没追上：照常可用，措辞如实说后端比实时慢
    return { ...base, state: 'connected', ...(session.catchUp?.lagging === true ? { catchUp: session.catchUp } : {}) };
  }
  return { ...base, state: 'connecting' };
}

/** session.state 里网关给了的排队进度（排队阶段才调用）。 */
function queueFieldsOf(session: VoiceLinkQueueFields): VoiceLinkQueueFields {
  return {
    ...(session.queuePosition !== undefined ? { queuePosition: session.queuePosition } : {}),
    ...(session.queueLength !== undefined ? { queueLength: session.queueLength } : {}),
    ...(session.queueEstimatedWaitSeconds !== undefined ? { queueEstimatedWaitSeconds: session.queueEstimatedWaitSeconds } : {}),
    ...(session.queueTicketId !== undefined ? { queueTicketId: session.queueTicketId } : {}),
  };
}

/** labelFor 读的字段（phase / 排队进度只在 connecting 时有意义，errorField 只在 unconfigured 时有意义）。 */
type VoiceLinkWording = Pick<
  VoiceLinkInfo,
  'state' | 'errorKind' | 'errorField' | 'phase' | 'queuePosition' | 'queueLength' | 'queueEstimatedWaitSeconds' | 'switching' | 'catchUp'
>;

/** init 参考音频的两个配置键（errorField 落在这两项上 → 标题说「参考音频不可用」，比笼统的「配置有误」准）。 */
const REF_AUDIO_FIELDS: ReadonlySet<string> = new Set(['o5-adapter.ttsPromptAudioPath', 'o5-adapter.systemRefAudioPath']);

/** 语音模型配置面（设置 › 模型与端点 › 前台语音模型，落到端点字段）：状态条「去设置 / 看详情」的默认落点。 */
export const O5_SETTINGS_PATH = '/settings?ns=o5-adapter&field=backendWsUrl';

/** 「跳过 TLS 证书校验」开关（o5-adapter 是模型组的面：深链打开分区「高级设置」并定位高亮）：连接失败原因是证书问题时的落点。 */
export const O5_TLS_SETTINGS_PATH = `/settings?ns=o5-adapter&field=${TLS_SKIP_FIELD}`;

/** 连不上的原因是证书校验没通过（自签 / 内网 CA 等；跳过校验能连上）：状态条把「看详情」换成直达开关的「去设置」。 */
export function voiceLinkCertProblem(link: Pick<VoiceLinkInfo, 'state' | 'reason'>): boolean {
  return link.state === 'failed' && isTlsCertificateProblem(link.reason);
}

/**
 * 状态条「去设置」的落点：unconfigured 且服务端指明了出错字段（errorField=`<命名空间>.<键>`）→ 深链到那个字段
 * （/settings?ns=<命名空间>&field=<键>，同设置页 ?ns=&field= 深链契约）；连不上且原因是证书问题 → 「跳过 TLS 证书校验」开关
 * （O5_TLS_SETTINGS_PATH）；其余 / 形状不对 → 语音模型端点字段（O5_SETTINGS_PATH）。
 */
export function voiceLinkSettingsPath(link: Pick<VoiceLinkInfo, 'state' | 'errorField' | 'reason'>): string {
  if (voiceLinkCertProblem(link)) return O5_TLS_SETTINGS_PATH;
  if (link.state !== 'unconfigured' || link.errorField === undefined) return O5_SETTINGS_PATH;
  const dot = link.errorField.indexOf('.');
  const ns = dot > 0 ? link.errorField.slice(0, dot) : '';
  const field = dot > 0 ? link.errorField.slice(dot + 1) : '';
  if (ns === '' || field === '') return O5_SETTINGS_PATH;
  return `/settings?${new URLSearchParams({ ns, field }).toString()}`;
}

/**
 * 状态条描述里要去掉的标题前缀（服务端原文以「<标题>：」开头时，描述不重复标题）：当前语言 + 基准语言（服务端原文是中文）的
 * 一句话状态；未配置且指明了出错字段时，服务端原文固定以「语音模型配置有误：」开头（参考音频那档标题更具体、对不上），一并认。
 */
export function voiceLinkReasonPrefixes(link: VoiceLinkWording): string[] {
  const current = words();
  const source = getMessages(SOURCE_LOCALE).shell.voiceLink;
  const prefixes = [labelFor(link, current), labelFor(link, source)];
  if (link.state === 'unconfigured' && link.errorField !== undefined) prefixes.push(current.label.misconfigured, source.label.misconfigured);
  return [...new Set(prefixes)];
}

/** 一句话状态（侧栏 / 右栏一行 / 标签提示共用措辞）。 */
export function voiceLinkLabel(link: VoiceLinkWording): string {
  return labelFor(link, words());
}

/**
 * 服务端原文语言（zh-CN）的一句话状态：服务端 reason 以「<标题>：」开头时，状态条据此识别并去掉重复前缀
 * （界面语言切成别的语言后，当前语言的标题对不上服务端的中文前缀）。
 */
export function voiceLinkSourceLabel(link: VoiceLinkWording): string {
  return labelFor(link, getMessages(SOURCE_LOCALE).shell.voiceLink);
}

/**
 * 预计等待的说法：网关给的是 0.1 秒精度的估算，不到 1 分钟按秒（向上取整），1 分钟起按分钟（四舍五入）；
 * 没给 / 0（网关估不出）/ 形状不对 → undefined（不写这一项）。
 */
function queueWaitText(seconds: number | undefined, { queue }: Pick<Messages['shell']['voiceLink'], 'queue'>): string | undefined {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const whole = Math.ceil(seconds);
  return whole < 60 ? queue.waitSeconds(whole) : queue.waitMinutes(Math.round(whole / 60));
}

/**
 * 连接中细分（排队 / 模型准备中 / 上下文处理中）的一句话：与状态条、会话标签同一套词表
 * （label.queued / preparing / switching + queue 换算）。词表由调用方按当前界面语言传入（纯函数，便于单测）。
 * 网关没给的项不写：位置 / 队列长度 / 预计等待，给了哪项写哪项；0 / 负数秒的估算不写。
 */
export function voiceLinkConnectingText(detail: ConnectingDetail, words: Pick<Messages['shell']['voiceLink'], 'label' | 'queue'>): string {
  const { label } = words;
  if (detail.phase === 'switching') return label.switching;
  if (detail.phase === 'preparing') return label.preparing;
  // 位置从 1 数（0 = 网关已分配，不会出现在排队阶段——出现了也不写「第 0 位」）
  const position = detail.queuePosition !== undefined && detail.queuePosition >= 1 ? detail.queuePosition : undefined;
  const wait = queueWaitText(detail.queueEstimatedWaitSeconds, words);
  return label.queued({
    ...(position !== undefined ? { position } : {}),
    ...(detail.queueLength !== undefined && detail.queueLength >= 1 ? { length: detail.queueLength } : {}),
    ...(wait !== undefined ? { wait } : {}),
  });
}

function labelFor(link: VoiceLinkWording, words: Messages['shell']['voiceLink']): string {
  const { label } = words;
  switch (link.state) {
    case 'loading':
      return label.loading;
    case 'unconfigured':
      // 服务端指明了出错字段：端点是填了的，只是某一项用不了——不再说「未配置」
      if (link.errorField !== undefined) return REF_AUDIO_FIELDS.has(link.errorField) ? label.refAudioUnavailable : label.misconfigured;
      return label.unconfigured;
    case 'ready':
      return label.ready;
    case 'connecting':
      if (link.switching) return voiceLinkConnectingText({ phase: 'switching' }, words);
      if (link.phase === 'queued') {
        return voiceLinkConnectingText(
          {
            phase: 'queued',
            queuePosition: link.queuePosition,
            queueLength: link.queueLength,
            queueEstimatedWaitSeconds: link.queueEstimatedWaitSeconds,
          },
          words,
        );
      }
      if (link.phase === 'preparing') {
        if (link.catchUp === undefined) return voiceLinkConnectingText({ phase: 'preparing' }, words);
        const { units, etaSeconds } = link.catchUp;
        return label.preparingCatchUp({ units, ...(etaSeconds !== undefined && etaSeconds > 0 ? { seconds: etaSeconds } : {}) });
      }
      return label.connecting;
    case 'connected':
      return link.catchUp?.lagging === true ? label.connectedLagging(link.catchUp.units) : label.connected;
    case 'failed':
      switch (link.errorKind) {
        case 'busy':
          return label.failedBusy;
        case 'closed':
          return label.failedClosed;
        case 'disabled':
          return label.failedDisabled;
        case 'unavailable':
          return label.failedUnavailable;
        default:
          return label.failed;
      }
  }
}

/** 需要用户处理的状态（未配置 / 失败）：侧栏、右栏一行据此切告警色。 */
export function voiceLinkNeedsAttention(state: VoiceLinkState): boolean {
  return state === 'unconfigured' || state === 'failed';
}

/** 状态点颜色：未配置 / 失败 = 告警色；已配置 / 已连接 = 正常色；未知 / 连接中 = 次要色。 */
export function voiceLinkDotColor(state: VoiceLinkState): string {
  if (voiceLinkNeedsAttention(state)) return STATUS_WARNING_FILL;
  if (state === 'ready' || state === 'connected') return STATUS_OK_FILL;
  return TEXT_SECONDARY;
}

/** 会话标签（对话页头 / 会话舱）：短词 + antd Tag 预设色；detail 给了 connecting 的细分阶段时措辞跟着细分。 */
export function voiceLinkTag(
  state: VoiceLinkState,
  detail: Pick<VoiceLinkInfo, 'phase' | 'queuePosition' | 'switching' | 'errorField'> = {},
): { text: string; color: string | undefined } {
  const { tag } = words();
  switch (state) {
    case 'connected':
      return { text: tag.connected, color: undefined };
    case 'unconfigured':
      return { text: detail.errorField !== undefined ? tag.misconfigured : tag.unconfigured, color: 'gold' };
    case 'failed':
      return { text: tag.failed, color: 'red' };
    default:
      if (state === 'connecting' && detail.switching) return { text: tag.switching, color: 'blue' };
      if (state === 'connecting' && detail.phase === 'queued') return { text: tag.queued(detail.queuePosition), color: 'blue' };
      if (state === 'connecting' && detail.phase === 'preparing') return { text: tag.preparing, color: 'blue' };
      return { text: tag.connecting, color: 'blue' };
  }
}

/**
 * 语音栏上「能不能开口 / 动手」：连上了**而且**模型侧已就绪（session.backendPhase 不在 queued / preparing）。
 * 没就绪时语音栏除「结束会话」外全禁——这期间说话模型听不到（init 还在预填 system，semantic-v4 实测十几到二十几秒），
 * 不禁会让人以为模型没反应。冷启动追帧（created 后还在消化积压，v4 实测 12–16 秒）服务端照报 preparing，同样禁着。
 * 老服务端 / gpt-live 不报 backendPhase（undefined）时按就绪处理，行为不变。
 */
export function voiceControlsReady(input: {
  status: 'idle' | 'connecting' | 'connected';
  inputPaused: boolean;
  backendPhase?: SessionBackendPhase;
}): boolean {
  if (input.status !== 'connected' || input.inputPaused) return false;
  return input.backendPhase !== 'queued' && input.backendPhase !== 'preparing';
}

/**
 * 排队提示旁能不能直接「取消排队」（= 结束这次会话，网关随连接断开取消该排队）：只给本会话第一条连接的排队——
 * 会话切换（rotation 正在 cutting）时排队的是新一代连接，结束会话会连带已有对话；有在跑的后台任务时结束要先选
 * 「让后台做完 / 停止」。这两种情况不给快捷入口，结束会话照旧走语音栏 / 会话舱的结束按钮。
 */
export function voiceLinkQueueCancelable(
  link: Pick<VoiceLinkInfo, 'state' | 'phase'>,
  context: { rotating: boolean; runningTasks: number },
): boolean {
  return link.state === 'connecting' && link.phase === 'queued' && !context.rotating && context.runningTasks === 0;
}
