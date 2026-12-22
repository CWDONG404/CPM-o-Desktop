/**
 * 中间语音球的动效素材（设计给的「Omni 对话气泡」3× 透明 WebP，转成 2×：336 px，按 ≈0.65 倍按钮边长显示）与选片状态机。
 * 纯逻辑，不碰 DOM：VoiceOrb 按它决定此刻播哪段、什么时候重播 / 接下一段。
 *
 * 素材（时长 / 是否循环都编码在文件里，这里照抄，到点由页面切换）：
 *   idle 待机（循环）· start 开始对话：入场与问候（一次，2.2 s）· greet 问候呼吸（循环）
 *   speak 普通讲话，含起始弹跳（一次，3.2 s）· think 普通思考（一次，2.6 s）
 *   mic-speak 开麦讲话，含起始弹跳（一次，8 s）· mic-think 开麦思考，气泡弹跳（循环）
 *
 * 状态 → 意图（coding 前台的通话一直开着麦）：
 *   没开会话 / 出错 → idle；连接中 → start（播完接 greet）；在听 → mic-think；你在说 → mic-speak（播完接 mic-think）；
 *   MiniCPM-o 5.5 在说 → speak（还在说就重播）；思考 / 交给 agent → think（同上）；静音 / 别处在通话 → greet。
 * 两条保护免得来回闪：入场（start）播完前不被打断（除非会话结束）；你说话的 mic-speak 不被「在听」打断，播完再回 mic-think。
 */
import type { VoiceOrbState } from '../VoiceOrb';
import greetUrl from './greet.webp';
import idleUrl from './idle.webp';
import micSpeakUrl from './mic-speak.webp';
import micThinkUrl from './mic-think.webp';
import speakUrl from './speak.webp';
import startUrl from './start.webp';
import thinkUrl from './think.webp';

export type BubbleClip = 'idle' | 'start' | 'greet' | 'speak' | 'think' | 'mic-speak' | 'mic-think';

export interface BubbleClipSpec {
  url: string;
  /** 一遍的时长（ms）。 */
  durationMs: number;
  /** 文件里是否无限循环；false = 播一次停在末帧。 */
  loop: boolean;
}

export const BUBBLE_CLIPS: Record<BubbleClip, BubbleClipSpec> = {
  idle: { url: idleUrl, durationMs: 4_800, loop: true },
  start: { url: startUrl, durationMs: 2_200, loop: false },
  greet: { url: greetUrl, durationMs: 3_400, loop: true },
  speak: { url: speakUrl, durationMs: 3_200, loop: false },
  think: { url: thinkUrl, durationMs: 2_600, loop: false },
  'mic-speak': { url: micSpeakUrl, durationMs: 8_000, loop: false },
  'mic-think': { url: micThinkUrl, durationMs: 4_800, loop: true },
};

/** 素材里球的直径约占画布 0.83；按钮边长 × 这个比例 = 素材显示边长（球的观感大小与原来的 Canvas 球一致）。 */
export const BUBBLE_ART_SCALE = 0.65;

/** 此刻想表达的状态（一个意图可能对应「先播入场、再接循环」的一串素材）。 */
export type BubbleIntent = 'idle' | 'start' | 'listen' | 'user' | 'speak' | 'think' | 'rest';

export function intentOf(state: VoiceOrbState): BubbleIntent {
  switch (state) {
    case 'idle':
    case 'error':
      return 'idle';
    case 'connecting':
      return 'start';
    case 'listening':
      return 'listen';
    case 'userSpeaking':
      return 'user';
    case 'speaking':
      return 'speak';
    case 'thinking':
    case 'delegating':
      return 'think';
    case 'muted':
    case 'following':
      return 'rest';
  }
}

export interface BubblePlay {
  clip: BubbleClip;
  intent: BubbleIntent;
  /** 这段开始播的时刻（ms）。 */
  since: number;
  /** 播放序号：变了就要从头播（重新给 img 一个新地址）。 */
  seq: number;
}

/** 通话中（会话已开）的意图：连接中途（会话切换 / 重连）再进 start 时不重播入场，改播 greet。 */
const IN_CALL: ReadonlySet<BubbleIntent> = new Set(['listen', 'user', 'speak', 'think', 'rest']);

function entryClip(intent: BubbleIntent, previous: BubblePlay | undefined): BubbleClip {
  switch (intent) {
    case 'idle':
      return 'idle';
    case 'start':
      return previous !== undefined && (IN_CALL.has(previous.intent) || previous.clip === 'greet') ? 'greet' : 'start';
    case 'listen':
      return 'mic-think';
    case 'user':
      return 'mic-speak';
    case 'speak':
      return 'speak';
    case 'think':
      return 'think';
    case 'rest':
      return 'greet';
  }
}

/** 一次性素材播完后接什么（speak / think 还在说 / 想就重播）。 */
const FOLLOW_ON: Partial<Record<BubbleClip, BubbleClip>> = { start: 'greet', 'mic-speak': 'mic-think', speak: 'speak', think: 'think' };

export function clipEnded(play: BubblePlay, now: number): boolean {
  const spec = BUBBLE_CLIPS[play.clip];
  return !spec.loop && now - play.since >= spec.durationMs;
}

/**
 * 下一步播什么。返回的 seq 与 previous 相同 = 接着播（不换图）；不同 = 从头播 clip。
 * 在两个时机调用：意图变了，以及一次性素材到点（见 nextCheckAt）。
 */
export function nextBubblePlay(previous: BubblePlay | undefined, intent: BubbleIntent, now: number): BubblePlay {
  const fresh = (clip: BubbleClip): BubblePlay => ({ clip, intent, since: now, seq: (previous?.seq ?? 0) + 1 });
  if (previous === undefined) return fresh(entryClip(intent, undefined));
  const ended = clipEnded(previous, now);
  if (intent !== previous.intent) {
    // 保护：入场没播完不打断（会话结束除外）；你说话的那段不被短暂的「在听」打断
    const held = !ended && ((previous.clip === 'start' && intent !== 'idle') || (previous.clip === 'mic-speak' && intent === 'listen'));
    if (held) return { ...previous, intent };
    const entry = entryClip(intent, previous);
    // 新意图的入口就是正在播的那段（循环中，或一次性还没播完）：不重播，只换意图
    if (entry === previous.clip && (BUBBLE_CLIPS[entry].loop || !ended)) return { ...previous, intent };
    return fresh(entry);
  }
  if (!ended) return previous;
  const entry = entryClip(intent, previous);
  // 被保护着播完的（意图早变了）：直接进新意图的入口；否则按素材顺序接下一段
  return fresh(previous.clip === entry ? (FOLLOW_ON[previous.clip] ?? previous.clip) : entry);
}

/** 什么时候需要再算一次（一次性素材的结束时刻）；循环素材 undefined。 */
export function nextCheckAt(play: BubblePlay): number | undefined {
  const spec = BUBBLE_CLIPS[play.clip];
  return spec.loop ? undefined : play.since + spec.durationMs;
}
