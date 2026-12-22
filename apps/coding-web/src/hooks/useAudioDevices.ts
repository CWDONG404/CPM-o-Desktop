/**
 * 「音频设备」的 React 侧：
 * - useSystemAudioDevices：GET /system/audio-devices（只在页面来自本机时查——服务端报的是它自己那台机器）；设备变化（store.audioDeviceEpoch）
 *   时立刻重取、1.5 秒后再取一次（macOS 插上耳机后切默认设备要一会儿）；面板开着时 10 秒刷新一次；挂载时顺手枚举一次设备、装上 devicechange 监听
 *   （枚举不需要授权，不弹权限框）；服务端报 unsupported-platform（非 macOS）后不再轮询 / 重取（systemDevicesWorthRefetching），
 *   面板照常只用浏览器枚举到的设备（没有系统默认设备名、不判外放回声）；
 * - useAudioDeviceSummary：store 的选择 / 会话实况 + 系统设备 → 当前输入 / 输出与回声风险（面板、按钮角标、开始页提示共用）；
 * - useMicLevelMeter：面板里的输入电平——会话进行中读会话电平，没会话时面板开着才临时开一路探针（只分析不上行），关面板即放掉麦克风。
 */
import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { SystemAudioDevicesResult } from '@cpmo/protocol';
import { SYSTEM_AUDIO_DEVICES_QUERY_KEY, fetchSystemAudioDevices } from '../api/system';
import { useAppInfo } from '../desktop/useAppInfo';
import { useInteractionSessionStore } from '../store/interactionSession';
import { shouldFallBackToDefault } from '../store/audioDevices';
import { summarizeAudioDevices, systemDevicesApplyTo, systemDevicesWorthRefetching, type AudioDeviceSummary } from '../store/audioEcho';
import { createMicLevelProbe, type MicLevelProbe } from '../utils/audio';

const SYSTEM_STALE_MS = 5_000;
const SYSTEM_PANEL_REFRESH_MS = 10_000;
/** 设备变化后第二次重取的延迟（等 macOS 把默认设备切过去）。 */
const SYSTEM_SETTLE_REFETCH_MS = 1_500;
const PROBE_POLL_MS = 100;

export function useSystemAudioDevices(options: { panelOpen?: boolean } = {}): SystemAudioDevicesResult | undefined {
  const desktop = useAppInfo().data?.desktop === true;
  const applies = systemDevicesApplyTo(window.location.hostname, desktop);
  const epoch = useInteractionSessionStore((state) => state.audioDeviceEpoch);
  const query = useQuery({
    queryKey: SYSTEM_AUDIO_DEVICES_QUERY_KEY,
    queryFn: fetchSystemAudioDevices,
    enabled: applies,
    staleTime: SYSTEM_STALE_MS,
    retry: false,
    refetchInterval: (current) => (options.panelOpen === true && systemDevicesWorthRefetching(current.state.data) ? SYSTEM_PANEL_REFRESH_MS : false),
  });
  const { refetch } = query;
  const worthRefetching = systemDevicesWorthRefetching(query.data);
  useEffect(() => {
    if (epoch === 0 || !applies || !worthRefetching) return undefined;
    void refetch();
    const timer = window.setTimeout(() => void refetch(), SYSTEM_SETTLE_REFETCH_MS);
    return () => window.clearTimeout(timer);
  }, [epoch, applies, worthRefetching, refetch]);
  useEffect(() => {
    void useInteractionSessionStore.getState().refreshAudioDevices();
  }, []);
  return applies ? query.data : undefined;
}

export function useAudioDeviceSummary(options: { panelOpen?: boolean } = {}): AudioDeviceSummary {
  const system = useSystemAudioDevices(options);
  const micDevices = useInteractionSessionStore((state) => state.micDevices);
  const micDeviceId = useInteractionSessionStore((state) => state.micDeviceId);
  const micDeviceLabel = useInteractionSessionStore((state) => state.micDeviceLabel);
  const micActive = useInteractionSessionStore((state) => state.micActive);
  const micFallbackLabel = useInteractionSessionStore((state) => state.micFallbackLabel);
  const speakerDevices = useInteractionSessionStore((state) => state.speakerDevices);
  const speakerDeviceId = useInteractionSessionStore((state) => state.speakerDeviceId);
  const speakerDeviceLabel = useInteractionSessionStore((state) => state.speakerDeviceLabel);
  const sinkSupported = useInteractionSessionStore((state) => state.sinkSupported);
  return useMemo(
    () => summarizeAudioDevices({ micDevices, micDeviceId, micDeviceLabel, micActive, micFallbackLabel, speakerDevices, speakerDeviceId, speakerDeviceLabel, sinkSupported }, system),
    [micDevices, micDeviceId, micDeviceLabel, micActive, micFallbackLabel, speakerDevices, speakerDeviceId, speakerDeviceLabel, sinkSupported, system],
  );
}

export interface MicLevelMeter {
  level: number;
  /** 会话中且已静音（电平归零，仍在发静音帧）。 */
  muted: boolean;
  /** 会话中但当前没有采集（设备丢了、正在补零）。 */
  unavailable: boolean;
  /** 探针打不开的原因（没会话时）。 */
  error: string | null;
}

/** 选中的麦克风开不了（不在 / 被占用）就退回系统默认；权限被拒照原样抛。 */
async function openProbe(deviceId: string | undefined): Promise<MicLevelProbe> {
  if (deviceId === undefined) return createMicLevelProbe();
  try {
    return await createMicLevelProbe(deviceId);
  } catch (cause) {
    if (!shouldFallBackToDefault(cause)) throw cause;
    return createMicLevelProbe();
  }
}

export function useMicLevelMeter(open: boolean): MicLevelMeter {
  const status = useInteractionSessionStore((state) => state.status);
  const sessionLevel = useInteractionSessionStore((state) => state.micLevel);
  const muted = useInteractionSessionStore((state) => state.muted);
  const micActive = useInteractionSessionStore((state) => state.micActive);
  const micDeviceId = useInteractionSessionStore((state) => state.micDeviceId);
  const [probeLevel, setProbeLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const live = status !== 'idle';

  useEffect(() => {
    if (!open || live || typeof navigator.mediaDevices?.getUserMedia !== 'function') return undefined;
    let cancelled = false;
    let probe: MicLevelProbe | null = null;
    let timer: number | undefined;
    setError(null);
    void openProbe(micDeviceId)
      .then((opened) => {
        if (cancelled) {
          opened.close();
          return;
        }
        probe = opened;
        // 授权之后设备才有名字：刷新一次列表
        void useInteractionSessionStore.getState().refreshAudioDevices();
        timer = window.setInterval(() => setProbeLevel(opened.readLevel()), PROBE_POLL_MS);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearInterval(timer);
      probe?.close();
      setProbeLevel(0);
    };
  }, [open, live, micDeviceId]);

  if (live) return { level: sessionLevel, muted, unavailable: status === 'connected' && micActive === null, error: null };
  return { level: probeLevel, muted: false, unavailable: false, error };
}
