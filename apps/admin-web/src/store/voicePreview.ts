/**
 * 音色试听（一次只播一个）：模块级单个 <audio>，playingKey 标出正在播的那张卡（库里的音色用 id，导入 / 录制的草稿用 'draft'）。
 * 播完 / 出错 / 换播别的都会把 playingKey 收回；出错时交回 onError 让调用方提示（不假装在播）。
 */
import { create } from 'zustand';

export const DRAFT_PREVIEW_KEY = 'draft';

interface VoicePreviewState {
  playingKey: string | null;
  play(key: string, src: string, onError?: () => void): void;
  stop(): void;
}

let element: HTMLAudioElement | null = null;

export const useVoicePreview = create<VoicePreviewState>()((set, get) => ({
  playingKey: null,
  play: (key, src, onError) => {
    get().stop();
    const audio = new Audio(src);
    element = audio;
    const settle = (): void => {
      if (element !== audio) return;
      element = null;
      set({ playingKey: null });
    };
    audio.onended = settle;
    audio.onerror = () => {
      settle();
      onError?.();
    };
    set({ playingKey: key });
    audio.play().catch(() => {
      if (element !== audio) return;
      settle();
      onError?.();
    });
  },
  stop: () => {
    const audio = element;
    element = null;
    if (audio !== null) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (get().playingKey !== null) set({ playingKey: null });
  },
}));

/** 在播就停、没在播就播（卡片上的「试听 / 停止」按钮）。 */
export function togglePreview(key: string, src: string, onError?: () => void): void {
  const state = useVoicePreview.getState();
  if (state.playingKey === key) state.stop();
  else state.play(key, src, onError);
}
