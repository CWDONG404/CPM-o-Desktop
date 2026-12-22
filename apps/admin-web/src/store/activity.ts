/**
 * 会话活动流的纯函数层：把各类事实合并成一条按时间穿插的活动序列——
 * 思考折叠块（模型思考 transcript.think；回放页来自 transcript 接口）+
 * 用户/助手话语气泡（spoken turn 切分见 store/turns.ts；回放页带来源：打字 / 语音转写 / 模型转写）+
 * 用户语音段气泡（无转写文字也出，播放条+时长）+ 系统提示行 + 「已委派后台」芯片 +
 * 后台中间消息紧凑行 + 「后台已返回」标记 + 前台委派动作标记（补充 / 回答 / 取消 / 查进度…，store/delegationActions.ts）+
 * 卡片 / 大段内容 / 画布 / 照片（前台 take_photo）内联条目 + 打断标记。UI（ActivityStream）只做渲染与滚动。
 *
 * 排序：ts 升序；同 ts 按入列先后稳定（各来源先展平再一次排序，
 * 展平顺序 = 思考 → 话语 → 语音段 → 系统提示 → 委派事件 → 委派动作 → 中间消息 → 打断，保证同秒内先见气泡后见芯片）。
 *
 * 语音段去重：用户 utterance 若已被某条用户转写条目按时间窗认领
 * （matchUtterance，与气泡上的回放钮同一口径），不再单独出气泡——
 * 有文字走文字气泡（自带回放钮），无认领才出纯音频气泡（「未转写」徽标）。
 *
 * 护栏：合并后的活动流按尾部截断 ACTIVITY_FEED_MAX 条（与转写 ring 同量级）；回放页全量（max=Infinity，
 * 渲染侧分批）。
 *
 * 截断之后、渲染之前还有两道纯函数：insertTimeGaps（间隔 ≥5 分钟插时间分隔线，本文件）→
 * groupProcess（思考 / 芯片 / 中间消息 / 返回标记收纳成过程组，store/processGroups.ts）。
 *
 * 单测：apps/admin-web/test/activity-feed.test.ts、test/activity-time-gaps.test.tsx
 */
import type {
  BrainTaskMessage,
  BrainTaskProgress,
  CardSpecLike,
  ContentBlockLike,
  ContentBlockMessage,
  DelegationActionDetail,
  DelegationActionKind,
  DelegationActionMessage,
  DelegationCardMessage,
  DelegationUpdateMessage,
  PhotoInfo,
} from '@cpmo/protocol';
import { isActionMarker } from './delegationActions';
import { matchUtterance, type ReplayUtterance } from './replay';

/** 活动流总条数上限（尾部保留；与实时转写 ring TRANSCRIPT_MAX_ENTRIES=200 一致）。 */
export const ACTIVITY_FEED_MAX = 200;

/** 话语来源（回放页 transcript 接口给出；实时转写不带）。 */
export type ActivitySource = 'typed' | 'asr' | 'model';

export interface ActivityUtterance {
  kind: 'utterance';
  id: string;
  ts: number;
  role: 'assistant' | 'user';
  text: string;
  /** true=turn 仍在进行（实时未收口条目；气泡显示打字光标态）。 */
  open?: boolean;
  /** true=该助手回合被打断（气泡出「已打断」小标签；store/interruptGate.ts 标记）。 */
  interrupted?: boolean;
  source?: ActivitySource;
  /** true=说话期间的临时字（两遍式第一遍，弱化显示；收段后被定稿原位替换）。 */
  partial?: boolean;
  /** 承载的录音段 id（回放钮据此精确对上录音段，缺省按时间窗匹配）。 */
  utteranceIds?: readonly string[];
}

/** 思考折叠块（模型思考；默认折叠、弱化）。 */
export interface ActivityThink {
  kind: 'think';
  id: string;
  ts: number;
  text: string;
  /** true=仍在流式到达（实时思考未收口）。 */
  open?: boolean;
}

/** 系统提示行（会话里的提示 / 状态说明，不是任何一方说的话）。 */
export interface ActivityNotice {
  kind: 'notice';
  id: string;
  ts: number;
  text: string;
}

/** 用户语音段气泡（无 ASR 转写也出：播放条 + 时长 + 「未转写」徽标）。 */
export interface ActivityVoice {
  kind: 'voice';
  id: string;
  ts: number;
  role: 'user';
  /** utterance id（回放通道 GET /recordings/:id.wav）。 */
  uttId: string;
  durationMs: number;
  hasAudio: boolean;
  /** ASR 回填的文字（''=未转写，气泡显示徽标）。 */
  text: string;
  textSource: 'model' | 'asr' | 'none';
}

/** 「⚙ 已委派后台」芯片（该委派 queued/running 首次出现时插入一次）。 */
export interface ActivityDelegated {
  kind: 'delegated';
  id: string;
  ts: number;
  delegationId: string;
  summary: string;
  /** true=前台 delegate_task 查询形态（不带 message，只查进度），false/缺省=带 message 的发起/追加任务。 */
  isQuery?: boolean;
}

/** 「↩ 后台已返回」标记（终态首次出现；failed/cancelled 变体由 status 区分）。 */
export interface ActivityReturned {
  kind: 'returned';
  id: string;
  ts: number;
  delegationId: string;
  summary: string;
  status: 'done' | 'failed' | 'cancelled';
  /** 会话结束后才落终态（经任务表补齐，没走实时帧）：结论没有口播，标记换文案。 */
  afterEnd?: true;
}

/**
 * 前台委派动作标记（「已补充到任务「X」：…」「查询了任务「X」的进度」「已取消任务「X」」…；delegation.action）：
 * 落在动作发生的时刻，不收进过程组（组锚在任务创建处，组内的步骤不在发生的位置）。新建任务不出这一行（过程组组头即标记）。
 */
export interface ActivityAction {
  kind: 'action';
  id: string;
  ts: number;
  action: DelegationActionKind;
  detail?: DelegationActionDetail;
  delegationId?: string;
  delegationIds?: readonly string[];
  /** 目标任务原话（帧里带的；老会话缺省，渲染层按任务号补）。 */
  title?: string;
  /** 这次调用交给后台的原话。 */
  text?: string;
  /** 回给前台的进度句（查进度 / 没去查时）。 */
  reply?: string;
  count?: number;
  /** 合并的相邻同类动作次数（≥2 显示「×N」，store/delegationActions.ts mergeActionRuns）。 */
  repeat?: number;
  /** 合并后最后一条的时刻（回放页时间轴定位落在合并段内也命中它）。 */
  endTs?: number;
}

/** 后台中间消息紧凑行（progress 灰 / tool_result 蓝 / control 橙）。 */
export interface ActivityBackstage {
  kind: 'backstage';
  id: string;
  ts: number;
  delegationId: string;
  /** 消息类别（已知类别见 components/workspace/taskEvents.ts；未知类别原样保留）。 */
  msgKind: string;
  content: string;
  /** 该条消息附带的展示卡片（后台搜索命中结构化结果时才有；渲染前再经 coerceCard 归一化）。 */
  card?: CardSpecLike;
  /** kind=progress 的结构化进度体（前端渲染"第 N/M 轮·阶段"芯片）。 */
  progress?: BrainTaskProgress;
}

/** 独立展示卡片行（前台 show_card 转发的 delegation.card；不挂在任何一条中间消息上）。 */
export interface ActivityCard {
  kind: 'card';
  id: string;
  ts: number;
  /** 归属委派（show_card 展示模型自有内容时缺省）。 */
  delegationId?: string;
  card: CardSpecLike;
}

/** 大段内容卡片行（前台调 show_card + tool_call_id 承接的 content.block；与六型卡片分开成行）。 */
export interface ActivityContentBlock {
  kind: 'contentBlock';
  id: string;
  ts: number;
  /** 归属委派（无则不携带）。 */
  delegationId?: string;
  /** 产出该块的前台 tool_call_id（需求里「编号与 Tool Call ID 绑定」的那个 id）。 */
  toolCallId?: string;
  block: ContentBlockLike;
}

export interface ActivityInterrupt {
  kind: 'interrupt';
  id: string;
  ts: number;
  unitIndex: number;
}

/** 画布条目（后台 show_canvas 产出；渲染层据 canvasId 从画布 store 取实况内联渲染）。 */
export interface ActivityCanvas {
  kind: 'canvas';
  id: string;
  ts: number;
  canvasId: string;
  title: string;
}

/** 照片条目（前台 take_photo 拍下的照片；按拍摄时刻插入，渲染层 PhotoInline 显示缩略图 + 保存）。 */
export interface ActivityPhoto {
  kind: 'photo';
  id: string;
  ts: number;
  photo: PhotoInfo;
}

export type ActivityItem =
  | ActivityThink
  | ActivityUtterance
  | ActivityVoice
  | ActivityNotice
  | ActivityDelegated
  | ActivityReturned
  | ActivityAction
  | ActivityBackstage
  | ActivityCard
  | ActivityContentBlock
  | ActivityCanvas
  | ActivityPhoto
  | ActivityInterrupt;

/** 过程项（思考 / 芯片 / 中间消息 / 返回标记）：渲染前由 store/processGroups.ts 收纳成过程组。 */
export type ProcessItem = ActivityThink | ActivityDelegated | ActivityBackstage | ActivityReturned;

/**
 * 时间分隔线（相邻两条间隔 ≥ TIME_GAP_MS 时插在后一条之前；不是事实条目，不占 ACTIVITY_FEED_MAX 配额）。
 * dayChanged=与前一条不在同一天（渲染带日期标签）。
 */
export interface ActivityTimeGap {
  kind: 'timegap';
  id: string;
  ts: number;
  dayChanged: boolean;
}

/** 渲染层拿到的条目（事实条目 + 时间分隔线）。 */
export type ActivityEntry = ActivityItem | ActivityTimeGap;

/** 相邻条目间隔达到这么久才插一条时间分隔线（微信 / iMessage 口径：5 分钟）。 */
export const TIME_GAP_MS = 5 * 60_000;

/** 本地日序号（跨日判定用：按本机时区取日，不按 UTC）。 */
function localDayOf(ts: number): number {
  const date = new Date(ts);
  return Math.floor((ts - date.getTimezoneOffset() * 60_000) / 86_400_000);
}

/**
 * 在间隔 ≥ gapMs 的相邻条目之间插时间分隔线：首条前不插（会话开始时刻头部已有）；
 * 在 buildActivityFeed 截断之后、分组渲染之前调用（分隔线不占条数配额）。输入须已按 ts 升序。
 */
export function insertTimeGaps(feed: readonly ActivityItem[], options: { gapMs?: number } = {}): ActivityEntry[] {
  const gapMs = options.gapMs ?? TIME_GAP_MS;
  const out: ActivityEntry[] = [];
  let prev: ActivityItem | undefined;
  for (const item of feed) {
    if (prev !== undefined && item.ts - prev.ts >= gapMs) {
      out.push({ kind: 'timegap', id: `tg-${item.ts}`, ts: item.ts, dayChanged: localDayOf(item.ts) !== localDayOf(prev.ts) });
    }
    out.push(item);
    prev = item;
  }
  return out;
}

/** 语音段输入的最小面（与 GET /sessions/:id/utterances 的 UtteranceItem 兼容）。 */
export interface ActivityFeedUtterance extends ReplayUtterance {
  text: string;
  textSource: 'model' | 'asr' | 'none';
}

export interface ActivityFeedInput {
  transcript: ReadonlyArray<{
    id: number | string;
    role: 'assistant' | 'user';
    text: string;
    ts: number;
    closed?: boolean;
    interrupted?: boolean;
    source?: ActivitySource;
    partial?: boolean;
    utteranceIds?: readonly string[];
  }>;
  /** 思考条目（缺省=无；open=仍在流式到达）。 */
  thinks?: ReadonlyArray<{ id: number | string; ts: number; text: string; open?: boolean }>;
  /** 系统提示（缺省=无）。 */
  notices?: ReadonlyArray<{ id: number | string; ts: number; text: string }>;
  /** delegation.update 全历史（同一委派多条状态推送——首见/终态由本层去重）。 */
  delegationEvents: readonly DelegationUpdateMessage[];
  /** 会话结束后才落终态的委派（delegationId → true；缺省=无）：返回标记带 afterEnd。 */
  settledAfterEnd?: Readonly<Record<string, true>>;
  /** delegationId → 中间消息（seq 已去重排序）。 */
  messagesByDelegation: Readonly<Record<string, readonly BrainTaskMessage[]>>;
  /** 前台委派动作（store/delegationActions.ts effectiveDelegationActions 的结果；新建任务不成行；缺省=无）。 */
  actions?: readonly DelegationActionMessage[];
  /** 前台 show_card 转发的独立卡片（按 delegationId+ts 去重；缺省=无）。 */
  cards?: readonly DelegationCardMessage[];
  /** 大段内容卡片（前台调 show_card + tool_call_id 承接；按 blockId 去重，缺省=无）。 */
  contentBlocks?: readonly ContentBlockMessage[];
  /** 画布实例（canvas store 的会话切片；按创建时刻各插一条内联条目）。 */
  canvases?: ReadonlyArray<{ canvasId: string; title: string; createdAt: number }>;
  /** 照片（GET /photos?sessionId= 的会话切片；按拍摄时刻各插一条，同 id 去重；缺省=无）。 */
  photos?: readonly PhotoInfo[];
  interrupts: ReadonlyArray<{ unitIndex: number; ts: number }>;
  /** 会话录音段（可缺省=不出语音段气泡；用户段未被转写条目认领时单独出气泡）。 */
  utterances?: readonly ActivityFeedUtterance[];
  /** 尾部保留条数（缺省 ACTIVITY_FEED_MAX；回放页传 Infinity 看全量）。 */
  max?: number;
}

const TERMINAL: ReadonlySet<string> = new Set(['done', 'failed', 'cancelled']);

/**
 * 委派的标题 = 任务原话：该委派最早一条非终态帧的摘要，与活动流「已转入后台任务」芯片同一口径。
 * 后来的追加帧（「追加：…」）和终态帧（摘要 = 结论 / 原因）不顶替它，实时与刷新回灌一致。
 * 全历史里没有非终态帧时返回 undefined，调用方退回委派最新态的摘要。
 */
export function delegationTitleOf(events: readonly DelegationUpdateMessage[], delegationId: string): string | undefined {
  let first: DelegationUpdateMessage | undefined;
  for (const event of events) {
    if (event.delegationId !== delegationId || TERMINAL.has(event.status)) continue;
    if (first === undefined || event.ts < first.ts) first = event;
  }
  return first?.summary;
}

/** 五类事实 → 时间升序活动流（同 ts 稳定：话语 → 语音段 → 芯片/标记 → 中间消息 → 打断）。 */
export function buildActivityFeed(input: ActivityFeedInput): ActivityItem[] {
  const items: Array<{ item: ActivityItem; order: number }> = [];
  let order = 0;
  const push = (item: ActivityItem): void => {
    items.push({ item, order });
    order += 1;
  };

  for (const think of input.thinks ?? []) {
    push({ kind: 'think', id: `t-${think.id}`, ts: think.ts, text: think.text, ...(think.open === true ? { open: true } : {}) });
  }

  for (const entry of input.transcript) {
    push({
      kind: 'utterance',
      id: `u-${entry.id}`,
      ts: entry.ts,
      role: entry.role,
      text: entry.text,
      ...(entry.closed !== true ? { open: true } : {}),
      ...(entry.interrupted === true ? { interrupted: true } : {}),
      ...(entry.source !== undefined ? { source: entry.source } : {}),
      ...(entry.partial === true ? { partial: true } : {}),
      ...(entry.utteranceIds !== undefined && entry.utteranceIds.length > 0 ? { utteranceIds: entry.utteranceIds } : {}),
    });
  }

  // 用户语音段：先算哪些段已被用户转写条目认领（与气泡回放钮同一 matchUtterance 口径），
  // 未认领的段单独出气泡——无 ASR 时用户说话在流里才有实体（播放条+「未转写」）
  const utterances = input.utterances ?? [];
  if (utterances.length > 0) {
    const claimed = new Set<string>();
    for (const entry of input.transcript) {
      // 打字输入没有录音段：不认领（否则会把同一时刻的语音段错当成它的回放）
      if (entry.role !== 'user' || entry.source === 'typed') continue;
      // 带录音段 id 的（两遍式临时字 / 定稿）按 id 精确认领；老服务端不带，按时间窗匹配
      if (entry.utteranceIds !== undefined && entry.utteranceIds.length > 0) {
        for (const id of entry.utteranceIds) claimed.add(id);
        continue;
      }
      const matched = matchUtterance({ role: 'user', ts: entry.ts }, utterances);
      if (matched !== undefined) claimed.add(matched.id);
    }
    for (const utterance of utterances) {
      if (utterance.role !== 'user' || claimed.has(utterance.id)) continue;
      push({
        kind: 'voice',
        id: `v-${utterance.id}`,
        ts: utterance.startedAt,
        role: 'user',
        uttId: utterance.id,
        durationMs: utterance.durationMs,
        hasAudio: utterance.hasAudio,
        text: utterance.text,
        textSource: utterance.textSource,
      });
    }
  }

  for (const notice of input.notices ?? []) {
    push({ kind: 'notice', id: `n-${notice.id}`, ts: notice.ts, text: notice.text });
  }

  // 委派事件：首见（queued/running）→ 芯片；首入终态 → 返回标记
  const started = new Set<string>();
  const returned = new Set<string>();
  const ordered = [...input.delegationEvents].sort((a, b) => a.ts - b.ts);
  for (const update of ordered) {
    if (TERMINAL.has(update.status)) {
      if (!returned.has(update.delegationId)) {
        returned.add(update.delegationId);
        push({
          kind: 'returned',
          id: `r-${update.delegationId}`,
          ts: update.ts,
          delegationId: update.delegationId,
          summary: update.summary,
          status: update.status as ActivityReturned['status'],
          ...(input.settledAfterEnd?.[update.delegationId] === true ? { afterEnd: true as const } : {}),
        });
      }
    } else if (!started.has(update.delegationId)) {
      started.add(update.delegationId);
      push({
        kind: 'delegated',
        id: `d-${update.delegationId}`,
        ts: update.ts,
        delegationId: update.delegationId,
        summary: update.summary,
        ...((update as { isQuery?: boolean }).isQuery === true ? { isQuery: true as const } : {}),
      });
    }
  }

  // 前台委派动作：各落在发生的时刻（新建任务由过程组组头表示，不另成行）
  for (const [index, action] of (input.actions ?? []).entries()) {
    if (!isActionMarker(action)) continue;
    push({
      kind: 'action',
      id: `a-${action.toolCallId ?? `${action.action}-${action.ts}-${index}`}`,
      ts: action.ts,
      action: action.action,
      ...(action.detail !== undefined ? { detail: action.detail } : {}),
      ...(action.delegationId !== undefined ? { delegationId: action.delegationId } : {}),
      ...(action.delegationIds !== undefined && action.delegationIds.length > 0 ? { delegationIds: action.delegationIds } : {}),
      ...(action.title !== undefined ? { title: action.title } : {}),
      ...(action.text !== undefined ? { text: action.text } : {}),
      ...(action.reply !== undefined ? { reply: action.reply } : {}),
      ...(action.count !== undefined ? { count: action.count } : {}),
    });
  }

  for (const [delegationId, messages] of Object.entries(input.messagesByDelegation)) {
    for (const message of messages) {
      push({
        kind: 'backstage',
        id: `m-${delegationId}-${message.seq}`,
        ts: message.ts,
        delegationId,
        msgKind: message.kind,
        content: message.content,
        ...(message.card !== undefined ? { card: message.card } : {}),
        ...(message.progress !== undefined ? { progress: message.progress } : {}),
      });
    }
  }

  // show_card 转发的独立卡片（同一委派同一时刻只留一张，防重连回灌重复插入）
  const seenCards = new Set<string>();
  for (const entry of input.cards ?? []) {
    const key = `${entry.delegationId ?? 'session'}-${entry.ts}`;
    if (seenCards.has(key)) continue;
    seenCards.add(key);
    push({
      kind: 'card',
      id: `c-${key}`,
      ts: entry.ts,
      ...(entry.delegationId !== undefined ? { delegationId: entry.delegationId } : {}),
      card: entry.card,
    });
  }

  // 大段内容卡片：按 blockId 去重（重连回灌与实时同口径，同块只出一张）
  const seenBlocks = new Set<string>();
  for (const entry of input.contentBlocks ?? []) {
    const blockId = entry.block.blockId;
    if (seenBlocks.has(blockId)) continue;
    seenBlocks.add(blockId);
    push({
      kind: 'contentBlock',
      id: `cb-${blockId}`,
      ts: entry.ts,
      ...(entry.delegationId !== undefined ? { delegationId: entry.delegationId } : {}),
      ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
      block: entry.block,
    });
  }

  // 画布：按创建时刻各插一条（实况渲染在 UI 层据 canvasId 自取；同 id 天然去重）
  for (const canvas of input.canvases ?? []) {
    push({ kind: 'canvas', id: `cv-${canvas.canvasId}`, ts: canvas.createdAt, canvasId: canvas.canvasId, title: canvas.title });
  }

  // 照片：按拍摄时刻各插一条（接口新的在前，排序统一在下面做；同 id 只出一次）
  const seenPhotos = new Set<string>();
  for (const photo of input.photos ?? []) {
    if (seenPhotos.has(photo.id)) continue;
    seenPhotos.add(photo.id);
    push({ kind: 'photo', id: `ph-${photo.id}`, ts: photo.createdAt, photo });
  }

  for (const interrupt of input.interrupts) {
    push({ kind: 'interrupt', id: `i-${interrupt.unitIndex}-${interrupt.ts}`, ts: interrupt.ts, unitIndex: interrupt.unitIndex });
  }

  const sorted = items.sort((a, b) => (a.item.ts !== b.item.ts ? a.item.ts - b.item.ts : a.order - b.order)).map((wrapped) => wrapped.item);
  const max = input.max ?? ACTIVITY_FEED_MAX;
  return Number.isFinite(max) ? sorted.slice(-max) : sorted;
}
