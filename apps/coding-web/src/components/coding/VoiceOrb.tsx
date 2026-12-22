/**
 * 中间的语音球：设计给的「Omni 对话气泡」透明 WebP 动效（素材与选片规则见 orb/bubbleClips.ts），外面包一个按钮（点击开始 / 结束会话）。
 * 状态由 deriveVoiceOrbState 从会话 store 推出（桌宠状态机 + 「你在说」细分）。
 *
 * 一次性素材要能从头重播：每段素材只下载一次存成 Blob，每次「从头播」给 img 一个新的 blob: 地址（浏览器按新图从第一帧解码），
 * 不走网络；Blob 还没到时退回素材地址。
 */
import { useEffect, useRef, useState } from 'react';
import type { InteractionLane } from '@cpmo/protocol';
import { derivePetStatus, type ConnectingDetail, type PetStatus, type PetStatusInput } from '../../pet/status';
import { BUBBLE_ART_SCALE, BUBBLE_CLIPS, intentOf, nextBubblePlay, nextCheckAt, type BubbleClip, type BubblePlay } from './orb/bubbleClips';

export type VoiceOrbState = 'idle' | 'connecting' | 'listening' | 'userSpeaking' | 'speaking' | 'thinking' | 'delegating' | 'error' | 'muted' | 'following';

/** 麦克风电平高于此值算「你在说」（store.micLevel 是 RMS×3 封顶 1 的口径）。 */
const USER_SPEAKING_LEVEL = 0.12;

export interface VoiceOrbInput {
  connection: PetStatusInput['connection'];
  connectionError: string | null;
  session: PetStatusInput['session'];
  speaking: boolean;
  liveDelegations: number;
  lane?: InteractionLane;
  muted: boolean;
  micLevel: number;
  following: boolean;
}

export function deriveVoiceOrbState(input: VoiceOrbInput): { state: VoiceOrbState; pet: PetStatus; errorText?: string; connecting?: ConnectingDetail } {
  const view = derivePetStatus({
    connection: input.connection,
    connectionError: input.connectionError,
    session: input.session,
    playing: input.speaking,
    liveDelegations: input.liveDelegations,
    lane: input.lane,
    muted: input.muted,
    liveElsewhere: input.following,
  });
  if (view.heldByMain) return { state: 'following', pet: input.speaking ? 'speaking' : 'listening' };
  switch (view.status) {
    case 'idle':
    case 'thinking':
    case 'speaking':
      return { state: view.status, pet: view.status };
    // 连接中：带上细分（排队 / 模型准备中 / 上下文处理中），状态行据此如实显示，而不是一律「正在连接…」
    case 'connecting':
      return { state: 'connecting', pet: 'connecting', ...(view.connecting !== undefined ? { connecting: view.connecting } : {}) };
    case 'error':
      return { state: 'error', pet: 'error', ...(view.errorText !== undefined ? { errorText: view.errorText } : {}) };
    case 'tool':
      return { state: 'delegating', pet: 'tool' };
    case 'listening':
      if (input.muted) return { state: 'muted', pet: 'idle' };
      return { state: input.micLevel >= USER_SPEAKING_LEVEL ? 'userSpeaking' : 'listening', pet: 'listening' };
  }
}

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/** 素材 Blob（模块级，全页共用；第一次用到球时整套预取，约 4 MB）。 */
const clipBlobs = new Map<BubbleClip, Blob>();
let preloading = false;

function preloadClips(): void {
  if (preloading) return;
  preloading = true;
  for (const [clip, spec] of Object.entries(BUBBLE_CLIPS) as Array<[BubbleClip, (typeof BUBBLE_CLIPS)[BubbleClip]]>) {
    void fetch(spec.url)
      .then((response) => (response.ok ? response.blob() : undefined))
      .then((blob) => {
        if (blob !== undefined) clipBlobs.set(clip, blob);
      })
      .catch(() => undefined); // 取不到就一直用素材地址
  }
}

/** 从头播一段素材的图片地址。 */
function clipSource(play: BubblePlay): { src: string; objectUrl: boolean } {
  const blob = clipBlobs.get(play.clip);
  if (blob !== undefined) return { src: URL.createObjectURL(blob), objectUrl: true };
  const spec = BUBBLE_CLIPS[play.clip];
  // 还没缓存好：一次性素材重播时加个参数让浏览器当新图（循环素材不需要）
  return { src: spec.loop || play.seq <= 1 ? spec.url : `${spec.url}?play=${play.seq}`, objectUrl: false };
}

export interface VoiceOrbProps {
  state: VoiceOrbState;
  size: number;
  label: string;
  disabled?: boolean;
  onClick(): void;
}

export function VoiceOrb({ state, size, label, disabled = false, onClick }: VoiceOrbProps) {
  // 减少动态：不重播一次性素材，只在待机 / 呼吸两段循环之间换
  const [reduced] = useState(prefersReducedMotion);
  const intent = reduced ? (intentOf(state) === 'idle' ? 'idle' : 'rest') : intentOf(state);
  const playRef = useRef<BubblePlay | undefined>(undefined);
  const [source, setSource] = useState<{ src: string; objectUrl: boolean; seq: number } | undefined>(undefined);

  useEffect(preloadClips, []);

  useEffect(() => {
    let timer: number | undefined;
    const advance = (): void => {
      const previous = playRef.current;
      const next = nextBubblePlay(previous, intent, Date.now());
      playRef.current = next;
      if (next.seq !== previous?.seq) {
        const fresh = clipSource(next);
        setSource((old) => {
          // 旧的 blob: 地址晚一点回收（新图还在解码时别把旧帧抽走）
          if (old?.objectUrl === true) window.setTimeout(() => URL.revokeObjectURL(old.src), 1_000);
          return { ...fresh, seq: next.seq };
        });
      }
      const at = nextCheckAt(next);
      if (at !== undefined) timer = window.setTimeout(advance, Math.max(0, at - Date.now()));
    };
    advance();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [intent]);

  useEffect(
    () => () => {
      setSource((old) => {
        if (old?.objectUrl === true) URL.revokeObjectURL(old.src);
        return old;
      });
    },
    [],
  );

  const art = Math.round(size * BUBBLE_ART_SCALE);
  return (
    <button
      type="button"
      className="cpm-voice-orb"
      data-state={state}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      style={{ width: size, height: size }}
    >
      {source !== undefined && (
        <img key={source.seq} className="cpm-voice-orb-art" src={source.src} width={art} height={art} alt="" aria-hidden draggable={false} />
      )}
    </button>
  );
}
