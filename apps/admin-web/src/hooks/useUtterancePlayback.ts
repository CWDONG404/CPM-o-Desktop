/**
 * ▶ 口播回放通道（活动流话语 / 语音段气泡共用；对话页与回放页同一套）：
 * 普通 HTMLAudioElement 播 GET /recordings/<uttId>.wav——不进上行链路、不碰实时播放队列（PcmPlayer）、
 * 不发任何 WS 帧；实时口播中（yield=true）回放侧让位：正在放的立刻停，新的不启动。
 * 连播：显示时合并出的气泡由多段录音组成（store/utteranceMerge.ts），toggle 带上 parts 就按顺序一段接一段放，
 * 进度按总时长走；顺序与失败处理在框架无关的 SequentialPlayer（utils/playlist.ts，单测直接喂音频替身），
 * 这里只包一层 React 状态。组件卸载时停掉。
 */
import { useEffect, useRef, useState } from 'react';
import { recordingUrl } from '../api/sessions';
import { SequentialPlayer, type PlaybackPart, type PlaybackState } from '../utils/playlist';

export type { PlaybackPart } from '../utils/playlist';

export interface UtterancePlayback {
  /** 正在回放的条目 id（toggle 传的 uttId；null=没在放）。 */
  playingId: string | null;
  /** 当前回放进度 0..1（语音段气泡的播放条填充；连播按总时长）。 */
  progress: number;
  /** 开播 / 再点暂停。parts = 依次连播的录音段（缺省或为空 = 只放 uttId 这一段）。 */
  toggle(uttId: string, parts?: readonly PlaybackPart[]): void;
  stop(): void;
}

export function useUtterancePlayback(yieldToLive: boolean): UtterancePlayback {
  const [state, setState] = useState<PlaybackState>({ playingId: null, progress: 0 });
  const playerRef = useRef<SequentialPlayer | null>(null);

  const toggle = (uttId: string, parts?: readonly PlaybackPart[]): void => {
    if (yieldToLive) return; // 实时口播优先：回放侧不启动（按钮已禁用，这里兜底）
    playerRef.current ??= new SequentialPlayer({ createAudio: () => new Audio(), urlOf: recordingUrl, onChange: setState });
    playerRef.current.toggle(uttId, parts);
  };
  const stop = (): void => playerRef.current?.stop();

  // 实时口播开始 → 先停回放侧（独立通道让位，实时音频不混音）
  useEffect(() => {
    if (yieldToLive) playerRef.current?.stop();
  }, [yieldToLive]);
  // 卸载收尾：停掉回放通道（不影响实时链路）
  useEffect(
    () => () => {
      playerRef.current?.dispose();
      playerRef.current = null;
    },
    [],
  );

  return { playingId: state.playingId, progress: state.progress, toggle, stop };
}
