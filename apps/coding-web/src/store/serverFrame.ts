/**
 * 服务端下行帧 → 会话视图的纯 reducer（持有窗口与跟随窗口共用；单测 test/live-follow.test.ts）。
 *
 * 背景（桌宠 / 对话页同步的设计说明）：桌宠持有会话时对话页只有一次台账快照、没有增量来源，
 * 两边信息不同步。修法是服务端把持有连接的下行白名单帧经管理 WS 广播（interaction.frame），非持有窗口「跟随」——
 * 两边必须走**同一个 reducer**，渲染出来的转写 / 时间轴 / 委派 / 卡片才会一致。
 *
 * 职责边界：只算状态，不碰 zustand / 播放器 / 定位 / 网络：
 * - 视图切片 SessionFrameView（store 状态的子集）→ 返回要合并的补丁（null = 无变化）；
 * - 跨帧的非响应式上下文 FrameReduceContext（打断闸门 / 转写 id 计数 / 五轨工具事件缓冲 / 委派状态迁移表）传入传出；
 * - 旁路效果（思考流 store、查询失效）只以 FrameEffects 描述，由调用方执行。
 * 持有者独有的帧（audio.out / prompt.* / client.location.request）不在这里：调用方先分流掉。
 */
import type {
  BrainTaskMessage,
  CardUpdateMessage,
  ContentBlockMessage,
  DelegationActionMessage,
  DelegationCardMessage,
  DelegationUpdateMessage,
  DelegationUpdateStatus,
  ForegroundToolMessage,
  InteractionObserverFrame,
  InteractionServerMessage,
  SessionStateMessage,
  TranscriptThinkMessage,
} from '@cpmo/protocol';
import { mergeDelegationMessages } from '../components/workspace/delegationMessages';
import { mergeDelegationAction } from './delegationActions';
import { mergeForegroundTool } from './foregroundTools';
import {
  INITIAL_INTERRUPT_GATE,
  appendTranscriptDelta,
  interruptedByServer,
  markTurnInterrupted,
  noteTurn,
  onUnitLane,
  type InterruptGate,
} from './interruptGate';
import { applyFinalTranscript, applyTranscriptPartial } from './partialTranscript';
import { mergeDelegationUpdate } from './taskStop';
import { closeTailTurn } from './turns';
import { deriveToolEvent, type UnitToolEvent, type WorkspaceUnit } from './unitTracks';

/** 时间轴滚动窗口（最近 60 个 unit ≈ 最近一分钟）。 */
export const UNITS_WINDOW = 60;
/** 转写与委派气泡的内存上限（环形）。 */
export const TRANSCRIPT_MAX_ENTRIES = 200;
export const DELEGATIONS_MAX = 20;
/** delegation.update 全历史与打断标记的内存上限（活动流数据源，环形）。 */
export const DELEGATION_EVENTS_MAX = 200;
export const INTERRUPTS_MAX = 50;
/** show_card 转发的独立卡片内存上限（活动流数据源，环形）。 */
export const DELEGATION_CARDS_MAX = 50;
/** 大段内容卡片内存上限（大段代码/文件编辑/长文；环形）。 */
export const CONTENT_BLOCKS_MAX = 50;

/**
 * 旁观白名单（与 @cpmo/protocol INTERACTION_OBSERVER_FRAME_TYPES 同值；前端对 protocol 只做类型依赖，常量写死——
 * 同 pet/session.ts 的做法）。不在名单里的帧由持有者分支自己处理。
 */
/**
 * 本前台过 reducer 的帧：协议旁观白名单 + foreground.tool（coding 前台独有，不进协议白名单——原管理界面的 reducer 是穷举 switch）。
 */
export type CodingFrame = InteractionObserverFrame | ForegroundToolMessage;

export const OBSERVER_FRAME_TYPES: readonly CodingFrame['type'][] = [
  'unit.tick',
  'transcript.delta',
  'transcript.partial',
  'transcript.think',
  'session.state',
  'delegation.update',
  'delegation.message',
  'delegation.card',
  'delegation.action',
  'content.block',
  'card.update',
  'foreground.tool',
];

export function isObserverFrame(message: InteractionServerMessage): message is CodingFrame {
  return (OBSERVER_FRAME_TYPES as readonly string[]).includes(message.type);
}

export interface TranscriptEntry {
  id: number;
  role: 'assistant' | 'user';
  text: string;
  /** 条目起点（首条增量到达时刻）——活动流按此排序穿插。 */
  ts: number;
  /**
   * spoken turn 已收口（store/turns.ts closeTailTurn：助手=lane 离开 speak，
   * 用户=lane 离开 listen）。收口后不再接增量——下一条增量另起新气泡；
   * 未收口的尾条目在气泡上显示打字光标态。
   */
  closed?: boolean;
  /** 助手口播回合号（服务端 transcript.delta.turn；回合号变了另起新气泡）。 */
  turn?: number;
  /** 该回合被打断（气泡出「已打断」小标签；打断即收口）。 */
  interrupted?: boolean;
  /** 这条承载的录音段 id（用户语音：临时字 / 定稿带；回放钮按它精确对上录音段）。 */
  utteranceIds?: string[];
  /** 临时字（两遍式第一遍，弱化显示）：收段后被同一段的定稿原位替换，没有定稿就撤掉（store/partialTranscript.ts）。 */
  partial?: boolean;
}

/** reducer 读写的视图切片（InteractionSessionState 的子集，结构兼容）。 */
export interface SessionFrameView {
  session: SessionStateMessage | null;
  units: WorkspaceUnit[];
  transcript: TranscriptEntry[];
  delegations: DelegationUpdateMessage[];
  delegationEvents: DelegationUpdateMessage[];
  delegationMessages: Record<string, BrainTaskMessage[]>;
  delegationCards: DelegationCardMessage[];
  /** 前台委派动作（delegation.action：补充 / 回答 / 取消 / 查进度…；活动流在发生时刻出一行标记）。 */
  delegationActions: DelegationActionMessage[];
  /** coding 前台：MiniCPM-o 5.5 自己调的前台工具（foreground.tool；对话记录在调用处出一行）。 */
  foregroundTools: ForegroundToolMessage[];
  contentBlocks: ContentBlockMessage[];
  interactiveCards: Record<string, CardUpdateMessage>;
  interrupts: Array<{ unitIndex: number; ts: number }>;
}

export function emptyFrameView(): SessionFrameView {
  return {
    session: null,
    units: [],
    transcript: [],
    delegations: [],
    delegationEvents: [],
    delegationMessages: {},
    delegationCards: [],
    delegationActions: [],
    foregroundTools: [],
    contentBlocks: [],
    interactiveCards: {},
    interrupts: [],
  };
}

/** 跨帧上下文（非响应式；不进 zustand）。 */
export interface FrameReduceContext {
  /** 打断闸门（最近回合号 / 已打断回合号 / 旧服务端回退闸）。 */
  gate: InterruptGate;
  /** 最近分配的转写条目 id（回灌后要抬到已有条目的最大 id 之上）。 */
  transcriptId: number;
  /** 五轨 input_event：delegation.update 推导出的工具事件缓冲，下一拍 unit.tick 消费落格。 */
  pendingToolEvents: UnitToolEvent[];
  /** 委派状态迁移表（deriveToolEvent 的 prevStatus 来源）。 */
  delegationStatus: ReadonlyMap<string, DelegationUpdateStatus>;
}

export function initialFrameContext(transcriptId = 0): FrameReduceContext {
  return { gate: INITIAL_INTERRUPT_GATE, transcriptId, pendingToolEvents: [], delegationStatus: new Map() };
}

export interface FrameReduceInput {
  /** 新条目的时刻（实时 = Date.now()；台账重放 = 落账时刻，活动流才按原时间排）。 */
  now: number;
  /** unit.tick 的本地附加轨（持有者：视频源 + 麦克风电平；跟随者没有 → 不带，轨道留空）。 */
  unitExtras?: Pick<WorkspaceUnit, 'videoSource' | 'rmsDb'>;
  /** session.state{interrupted} 时本地播放器是否还在出声（持有者 player.clear() 的返回；跟随者 false）。 */
  wasPlaying?: boolean;
}

/** 调用方要执行的旁路效果。 */
export interface FrameEffects {
  /** 喂思考流 store（store/thinking）。 */
  think?: TranscriptThinkMessage;
  /** 思考流打断（被打断回合的残留思考丢弃）。 */
  thinkInterrupt?: boolean;
  /** 委派状态变了：/tasks 缓存失效。 */
  invalidateTasks?: boolean;
  /** 会话身份 / 标题 / 结束变了：/sessions 缓存失效。 */
  invalidateSessions?: boolean;
}

export interface FrameReduceResult {
  /** 要合并进 store 的补丁；null = 视图无变化。 */
  view: Partial<SessionFrameView> | null;
  ctx: FrameReduceContext;
  effects: FrameEffects;
}

/** 一帧白名单消息入视图。 */
export function reduceServerFrame(
  view: SessionFrameView,
  message: CodingFrame,
  ctx: FrameReduceContext,
  input: FrameReduceInput,
): FrameReduceResult {
  const effects: FrameEffects = {};
  switch (message.type) {
    case 'unit.tick': {
      // 打断回退闸（旧服务端不带回合号）：lane 离开 speak = 模型已让位，之后的口播属于新回合
      const gate = onUnitLane(ctx.gate, message.lane);
      // 五轨就地推导（不改协议）：视频源 / rmsDb 由持有者给；工具事件 = 委派状态迁移缓冲
      const toolEvents = ctx.pendingToolEvents;
      const unit: WorkspaceUnit = { ...message, ...(input.unitExtras ?? {}), ...(toolEvents.length > 0 ? { toolEvents } : {}) };
      // spoken turn 收口：lane 离开 speak/listen 时给尾条目落 closed 标（无事可做时原引用返回）
      const transcript = closeTailTurn(view.transcript, message.lane);
      return {
        view: {
          units: [...view.units, unit].slice(-UNITS_WINDOW),
          ...(transcript !== view.transcript ? { transcript } : {}),
          ...(message.interrupted === true
            ? { interrupts: [...view.interrupts, { unitIndex: message.unitIndex, ts: message.ts }].slice(-INTERRUPTS_MAX) }
            : {}),
        },
        ctx: { ...ctx, gate, pendingToolEvents: [] },
        effects,
      };
    }
    case 'transcript.delta': {
      const gate = message.role === 'assistant' ? noteTurn(ctx.gate, message.turn) : ctx.gate;
      let transcriptId = ctx.transcriptId;
      // 两遍式：同一段的临时字原位换成定稿（不另起气泡、不跳动；规则见 store/partialTranscript.ts）
      const replaced = message.role === 'user' ? applyFinalTranscript(view.transcript, message) : undefined;
      // 同一说话方的连续增量并进未收口的尾条目；已收口 / 助手回合号变了另起新气泡；被打断回合的残留助手文本丢弃
      const transcript =
        replaced ??
        appendTranscriptDelta(view.transcript, message, gate, (fields): TranscriptEntry => {
          transcriptId += 1;
          return { id: transcriptId, ...fields, ts: input.now };
        });
      return {
        view: transcript === view.transcript ? null : { transcript: transcript.slice(-TRANSCRIPT_MAX_ENTRIES) },
        ctx: gate === ctx.gate && transcriptId === ctx.transcriptId ? ctx : { ...ctx, gate, transcriptId },
        effects,
      };
    }
    case 'transcript.partial': {
      let transcriptId = ctx.transcriptId;
      // 说话期间的临时字（替换语义）：按录音段 id 另起 / 原位更新 / 撤掉临时气泡
      const transcript = applyTranscriptPartial(view.transcript, message, (fields): TranscriptEntry => {
        transcriptId += 1;
        return { id: transcriptId, ...fields, ts: input.now };
      });
      return {
        view: transcript === view.transcript ? null : { transcript: transcript.slice(-TRANSCRIPT_MAX_ENTRIES) },
        ctx: transcriptId === ctx.transcriptId ? ctx : { ...ctx, transcriptId },
        effects,
      };
    }
    case 'transcript.think':
      // 模型思考流 → 思考流 store（对话页活动流的思考折叠块；打断后的残留由它丢弃）
      return { view: null, ctx, effects: { think: message } };
    case 'delegation.update': {
      // 五轨 input_event：状态迁移（首见握手/首入终态回填）推导脉冲，下一拍落格
      const toolEvent = deriveToolEvent(ctx.delegationStatus.get(message.delegationId), message);
      const delegationStatus = new Map(ctx.delegationStatus);
      delegationStatus.set(message.delegationId, message.status);
      // 合并而非整体替换：新帧缺 cancelReason / frontDetached 时保留旧值（最终 cancelled 帧可能不带原因）
      const prev = view.delegations.find((item) => item.delegationId === message.delegationId);
      const rest = view.delegations.filter((item) => item.delegationId !== message.delegationId);
      return {
        view: {
          delegations: [mergeDelegationUpdate(prev, message), ...rest].slice(0, DELEGATIONS_MAX),
          delegationEvents: [...view.delegationEvents, message].slice(-DELEGATION_EVENTS_MAX),
        },
        ctx: {
          ...ctx,
          delegationStatus,
          pendingToolEvents: toolEvent !== undefined ? [...ctx.pendingToolEvents, toolEvent] : ctx.pendingToolEvents,
        },
        effects: { invalidateTasks: true },
      };
    }
    case 'delegation.message':
      // 活动流后台中间消息（没收到此帧时芯片仍在，行缺省）
      return {
        view: {
          delegationMessages: {
            ...view.delegationMessages,
            [message.delegationId]: mergeDelegationMessages(view.delegationMessages[message.delegationId] ?? [], [
              {
                seq: message.seq,
                taskId: message.delegationId,
                role: message.role,
                kind: message.kind,
                content: message.content,
                ...(message.card !== undefined ? { card: message.card } : {}),
                ...(message.progress !== undefined ? { progress: message.progress } : {}),
                iteration: message.iteration,
                ts: message.ts,
              },
            ]),
          },
        },
        ctx,
        effects,
      };
    case 'delegation.card':
      // 前台 show_card 转发：卡片不挂在任何一条中间消息上，单独入流
      return { view: { delegationCards: [...view.delegationCards, message].slice(-DELEGATION_CARDS_MAX) }, ctx, effects };
    case 'delegation.action':
      // 前台委派动作：同一调用后到者覆盖（重放幂等），活动流在发生时刻出一行标记
      return { view: { delegationActions: mergeDelegationAction(view.delegationActions, message) }, ctx, effects };
    case 'foreground.tool':
      return { view: { foregroundTools: mergeForegroundTool(view.foregroundTools, message) }, ctx, effects };
    case 'content.block': {
      // 同 blockId 重复到达时替换（回灌/重放幂等）——按 blockId 去重而不是无脑追加
      const rest = view.contentBlocks.filter((item) => item.block.blockId !== message.block.blockId);
      return { view: { contentBlocks: [...rest, message].slice(-CONTENT_BLOCKS_MAX) }, ctx, effects };
    }
    case 'card.update':
      // 交互卡片更新：键优先 eventId（前端点选上报时带的同一个标识），再退 cardId，最后 ts 兜底
      return {
        view: { interactiveCards: { ...view.interactiveCards, [message.eventId ?? message.cardId ?? `ts-${message.ts}`]: message } },
        ctx,
        effects,
      };
    case 'session.state': {
      const previous = view.session;
      const patch: Partial<SessionFrameView> = { session: message };
      let gate = ctx.gate;
      if (message.interrupted === true) {
        // 打断（用户点打断 / 模型被插话让位）：丢弃被打断回合的残留，给该回合气泡标「已打断」；播放队列由持有者清
        gate = interruptedByServer(gate, message.interruptedTurn);
        effects.thinkInterrupt = true;
        const transcript = markTurnInterrupted(view.transcript, message.interruptedTurn ?? gate.lastTurn, input.wasPlaying === true);
        if (transcript !== view.transcript) patch.transcript = transcript;
      }
      // 会话建立 / 起标题 / 结束 → 让 /sessions 缓存失效（侧栏立刻出现，不等轮询）
      if (previous?.sessionId !== message.sessionId || previous?.title !== message.title || previous?.active !== message.active) {
        effects.invalidateSessions = true;
      }
      return { view: patch, ctx: gate === ctx.gate ? ctx : { ...ctx, gate }, effects };
    }
  }
}
