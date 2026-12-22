/**
 * 自绘音频播放条（替代原生 <audio controls>：原生控件重、样式不统一、窄容器里会盖住旁边信息）。
 * ▶/⏸ + 细进度轨（点击跳转，Range 拖动语义保留）+ mm:ss 等宽时间；preload 语义=首次播放才建
 * Audio 元素（列表不预拉 WAV）。同屏互斥：任意实例开播，暂停上一个在播的（模块级登记）。
 * 连播：给 playlist（多段，按顺序）时一段放完接下一段，进度 / 时间按总时长走，点进度条跳到对应段的对应位置
 * （会话页「对话」tab 的合并气泡由多段录音组成，见 store/utteranceMerge.ts）。
 * 样式对齐活动流语音段气泡的播放条（ActivityStream renderVoiceBar 同一语言）。
 */
import React from 'react';
import { Tooltip } from 'antd';
import { PauseCircleOutlined, PlayCircleOutlined } from '@ant-design/icons';
import { ACCENT, BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../theme/tokens';
import { playlistOffsetMs, playlistProgress, playlistSeek, playlistTotalMs } from '../utils/playlist';

/** 同屏互斥：当前在播实例的暂停回调（新实例开播时先停它）。 */
let pauseActive: (() => void) | null = null;

const fmtClock = (seconds: number): string => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

/** 连播的一段。 */
export interface AudioPlaySource {
  src: string;
  /** 元数据时长（ms；进度按总时长算）。 */
  durationMs: number;
}

export interface AudioPlayBarProps {
  src: string;
  /** 连播：依次播放的多段（给了两段以上就按它放、忽略 src）。 */
  playlist?: readonly AudioPlaySource[];
  /** 已知时长（ms；元数据加载前先用它显示总长）。 */
  durationMs?: number;
  /** 播放条整体宽度（缺省弹性撑满父容器）。 */
  width?: number | string;
  /** 无障碍名称（如「回放：我的语音段」）。 */
  label?: string;
}

export function AudioPlayBar({ src, playlist, durationMs, width, label = '回放音频' }: AudioPlayBarProps) {
  const multi = playlist !== undefined && playlist.length > 1;
  const sources: readonly AudioPlaySource[] = multi ? playlist : [{ src, durationMs: durationMs ?? 0 }];
  const sourcesRef = React.useRef(sources);
  sourcesRef.current = sources;
  const audioRef = React.useRef<HTMLAudioElement | null>(null);
  /** 连播当前段下标（单段恒为 0）。 */
  const indexRef = React.useRef(0);
  /** 元数据未就绪时要跳的位置：单段记比例（时长未知），连播记段内秒数。 */
  const pendingSeekRef = React.useRef<{ fraction: number } | { seconds: number } | null>(null);
  const [playing, setPlaying] = React.useState(false);
  const [progress, setProgress] = React.useState(0); // 0..1
  const [duration, setDuration] = React.useState<number>(multi ? playlistTotalMs(sources) / 1000 : durationMs !== undefined ? durationMs / 1000 : 0);
  const [current, setCurrent] = React.useState(0);
  // 连播的段会随轮询变多（进行中的会话）：总时长跟着元数据走
  const totalSec = multi ? playlistTotalMs(sources) / 1000 : undefined;
  React.useEffect(() => {
    if (totalSec !== undefined) setDuration(totalSec);
  }, [totalSec]);
  /** 事件回调里判连播（回调建一次，段数可能之后才变）。 */
  const isMulti = (): boolean => sourcesRef.current.length > 1;

  /** 切到第 index 段（连播）；不开播。 */
  const load = (audio: HTMLAudioElement, index: number): void => {
    indexRef.current = index;
    audio.src = sourcesRef.current[index]?.src ?? src;
  };

  const ensureAudio = (): HTMLAudioElement => {
    let audio = audioRef.current;
    if (audio !== null) return audio;
    audio = new Audio();
    audio.preload = 'none';
    load(audio, 0);
    audio.onloadedmetadata = () => {
      const el = audioRef.current;
      if (el === null) return;
      if (!isMulti() && Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
      const pending = pendingSeekRef.current;
      if (pending !== null) {
        el.currentTime = 'fraction' in pending ? pending.fraction * el.duration : pending.seconds;
        pendingSeekRef.current = null;
      }
    };
    audio.ontimeupdate = () => {
      const el = audioRef.current;
      if (el === null) return;
      if (isMulti()) {
        const list = sourcesRef.current;
        setCurrent(playlistOffsetMs(list, indexRef.current) / 1000 + el.currentTime);
        setProgress(playlistProgress(list, indexRef.current, el.currentTime));
        return;
      }
      if (!Number.isFinite(el.duration) || el.duration <= 0) return;
      setCurrent(el.currentTime);
      setProgress(Math.min(el.currentTime / el.duration, 1));
    };
    audio.onended = () => {
      const el = audioRef.current;
      if (el !== null && indexRef.current + 1 < sourcesRef.current.length) {
        // 连播：接着放下一段
        load(el, indexRef.current + 1);
        void el.play().catch(() => setPlaying(false));
        return;
      }
      if (el !== null && indexRef.current !== 0) load(el, 0); // 放完回到第一段，下次从头放
      setPlaying(false);
      setProgress(0);
      setCurrent(0);
    };
    audio.onerror = () => setPlaying(false);
    audioRef.current = audio;
    return audio;
  };

  const pause = React.useCallback((): void => {
    audioRef.current?.pause();
    setPlaying(false);
  }, []);

  const toggle = (): void => {
    if (playing) {
      pause();
      if (pauseActive === pause) pauseActive = null;
      return;
    }
    const audio = ensureAudio();
    if (pauseActive !== null && pauseActive !== pause) pauseActive();
    pauseActive = pause;
    setPlaying(true);
    void audio.play().catch(() => setPlaying(false));
  };

  const seek = (event: React.MouseEvent<HTMLDivElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    const fraction = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const audio = ensureAudio();
    setProgress(fraction);
    if (multi) {
      // 连播：时长取元数据，直接算出落在哪一段、段内第几秒
      const { index, offsetSec } = playlistSeek(sourcesRef.current, fraction);
      setCurrent(playlistOffsetMs(sourcesRef.current, index) / 1000 + offsetSec);
      if (index !== indexRef.current) {
        load(audio, index);
        pendingSeekRef.current = { seconds: offsetSec };
        if (playing) void audio.play().catch(() => setPlaying(false));
        else toggle();
        return;
      }
      if (Number.isFinite(audio.duration) && audio.duration > 0) audio.currentTime = offsetSec;
      else pendingSeekRef.current = { seconds: offsetSec };
      if (!playing) toggle();
      return;
    }
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = fraction * audio.duration;
      setCurrent(audio.currentTime);
    } else {
      // 元数据未就绪（preload=none）：记住目标比例，顺手开播（点进度即想听）
      pendingSeekRef.current = { fraction };
      if (!playing) toggle();
    }
  };

  // 卸载收尾：停播放、让出互斥位
  React.useEffect(
    () => () => {
      audioRef.current?.pause();
      audioRef.current = null;
      if (pauseActive === pause) pauseActive = null;
    },
    [pause],
  );

  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, width: width ?? '100%', minWidth: 140, maxWidth: '100%' }}>
      <Tooltip title={playing ? '暂停' : '播放'}>
        <button
          type="button"
          aria-label={`${playing ? '暂停' : '播放'}：${label}`}
          onClick={toggle}
          style={{
            border: 'none',
            background: 'transparent',
            padding: 0,
            lineHeight: 1,
            cursor: 'pointer',
            color: playing ? ACCENT : TEXT_SECONDARY,
            fontSize: 16,
            flex: 'none',
          }}
        >
          {playing ? <PauseCircleOutlined /> : <PlayCircleOutlined />}
        </button>
      </Tooltip>
      <div
        role="slider"
        aria-label={`${label} 进度（点击跳转）`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(progress * 100)}
        onClick={seek}
        style={{ flex: 1, minWidth: 64, height: 14, display: 'flex', alignItems: 'center', cursor: 'pointer' }}
      >
        <span aria-hidden style={{ flex: 1, height: 4, borderRadius: 2, background: BORDER_SUBTLE, overflow: 'hidden', display: 'block' }}>
          <span style={{ display: 'block', height: '100%', width: `${Math.round(progress * 100)}%`, background: ACCENT, borderRadius: 2, transition: 'width 120ms linear' }} />
        </span>
      </div>
      <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>
        {fmtClock(current)}/{fmtClock(duration)}
      </span>
    </span>
  );
}
