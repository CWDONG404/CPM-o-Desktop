/**
 * 桌宠页「喊名字开始对话」的 React 粘合（逻辑在 wake.ts，契约 docs/desktop-pet.md §11）：
 * 每页一个 WakeListener；武装条件随开关 / 桌宠可见 / 会话归属变化重评，本页会话 status 走 store 同步订阅（bindWakeArming）；
 * 卸载即解除武装（放掉麦克风）。返回监听状态（状态条附注用）。
 */
import { useEffect, useRef, useState } from 'react';
import { useInteractionSessionStore } from '../store/interactionSession';
import { WakeListener, bindWakeArming, type WakeArmingInputs, type WakeState } from './wake';

export interface UseWakeToTalkOptions extends WakeArmingInputs {
  /** 听到唤醒词（麦克风已放掉）：页面播唤醒动作、开会话。 */
  onWake(keyword: string): void;
}

export function useWakeToTalk({ enabled, petVisible, liveActive, onWake }: UseWakeToTalkOptions): WakeState {
  const [state, setState] = useState<WakeState>({ kind: 'off' });
  const onWakeRef = useRef(onWake);
  onWakeRef.current = onWake;
  const listenerRef = useRef<WakeListener | null>(null);
  if (listenerRef.current === null) {
    listenerRef.current = new WakeListener({
      onWake: (keyword) => onWakeRef.current(keyword),
      onState: setState,
      // 与会话同一个输入设备（开始页 / 音频设备面板选的）；不在了退回系统默认
      deviceId: () => useInteractionSessionStore.getState().micDeviceId,
    });
  }

  useEffect(() => {
    const listener = listenerRef.current;
    if (listener === null) return undefined;
    return bindWakeArming(listener, { enabled, petVisible, liveActive }, useInteractionSessionStore);
  }, [enabled, petVisible, liveActive]);

  useEffect(
    () => () => {
      listenerRef.current?.disarm();
    },
    [],
  );

  return state;
}
