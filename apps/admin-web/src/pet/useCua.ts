/**
 * 桌宠「只操作电脑」模式（pet.mode='cua'）的 React 粘合（逻辑在 cua.ts）：
 * - start：先查 /cua/status，开不起来就把原因放进 notice（不开麦克风）；能开就按 cua.route 走——
 *   asr = 本页一条 CuaAudioLink（/ws/cua）；o5 = 本页交互会话（startSession surface='cua'，不静音、开工具调用、带视频，
 *   走 MiniCPM-o 5.5 控制 / Freefall：MiniCPM-o 5.5 实时听 + 看屏幕，直接调 act / find / check / say / draw 工具；工具由 core 本地执行）；
 * - 两条路线的 cua.event 过同一个 reduceCuaEvent（o5 路线经 store 的 subscribeCuaEvents）；
 * - stop：asr 关通道（服务端取消在执行的指令）；o5 结束本页会话；查可用性途中点停 = 作废这次开始；
 * - 指令告一段落（done / error / ask 且没有在跑的步骤）后 bubbleSeconds 秒收起气泡；模式关掉（切回 duplex）/ 卸载即结束。
 * duplex 模式下这里什么都不做（enabled=false 时不开任何通道，也不碰语音对话会话）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CuaRoute } from '@cpmo/protocol';
import { useMessages } from '../i18n/messages';
import { subscribeCuaEvents, useInteractionSessionStore } from '../store/interactionSession';
import {
  CuaAudioLink,
  EMPTY_CUA_VIEW,
  cuaMissingPermissions,
  cuaStartBlocker,
  cuaViewHasContent,
  cuaViewSettled,
  fetchCuaStatus,
  reduceCuaEvent,
  requestCuaPermissions,
  type CuaPhase,
  type CuaView,
} from './cua';
import { endSession, startSession } from './session';

/** 不可用原因 / 通道异常结束的提示最少停留多久。 */
const NOTICE_MIN_MS = 6_000;

export interface UseCuaModeOptions {
  /** pet.mode === 'cua'。 */
  enabled: boolean;
  /** 气泡停留秒数（pet.bubbleSeconds）。 */
  bubbleSeconds: number;
}

export interface CuaModeState {
  phase: CuaPhase;
  /** 本次（或上一次）开始走的路线。 */
  route: CuaRoute | undefined;
  view: CuaView;
  /** 开不起来的原因 / 通道异常结束的原因（null = 没有）。 */
  notice: string | null;
  dismissNotice(): void;
  start(): void;
  stop(): void;
  /** 取消正在执行的指令（asr 路线；o5 路线没有单独的取消，等同 stop）。 */
  cancel(): void;
  /** 键入一句指令（asr = cua.text；o5 = 会话文本通道）。返回是否发出。 */
  sendText(text: string): boolean;
}

export function useCuaMode({ enabled, bubbleSeconds }: UseCuaModeOptions): CuaModeState {
  const [linkPhase, setLinkPhase] = useState<CuaPhase>('off');
  const [route, setRoute] = useState<CuaRoute | undefined>(undefined);
  const [view, setView] = useState<CuaView>(EMPTY_CUA_VIEW);
  const [notice, setNotice] = useState<string | null>(null);
  // 查不到状态时的兜底提示文案（界面语言）
  const statusUnavailable = useMessages().pet.notice.cuaStatusUnavailable;
  const statusUnavailableRef = useRef(statusUnavailable);
  statusUnavailableRef.current = statusUnavailable;
  /** o5 路线：已调 startSession、store 还没离开 idle（这段时间也算「准备中」）。 */
  const [o5Pending, setO5Pending] = useState(false);
  const linkRef = useRef<CuaAudioLink | null>(null);
  const routeRef = useRef<CuaRoute | undefined>(undefined);
  /** 每次 start / stop 递增：查可用性回来时据此判断是不是已经作废。 */
  const tokenRef = useRef(0);

  // o5 路线的阶段跟着本页会话 store 走
  const storeStatus = useInteractionSessionStore((state) => state.status);
  const sessionActive = useInteractionSessionStore((state) => state.session?.active === true);
  useEffect(() => {
    if (storeStatus !== 'idle') setO5Pending(false);
  }, [storeStatus]);
  let phase: CuaPhase = linkPhase;
  if (route === 'o5' && linkPhase === 'off') {
    if (storeStatus === 'idle') phase = o5Pending ? 'connecting' : 'off';
    else phase = storeStatus === 'connected' && sessionActive ? 'listening' : 'connecting';
  }

  // o5 路线的事件随交互 WS 下发（只有本页持有 surface=cua 的会话时才会有）
  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeCuaEvents((event) => setView((current) => reduceCuaEvent(current, event)));
  }, [enabled]);

  const stop = useCallback(() => {
    tokenRef.current += 1;
    const link = linkRef.current;
    linkRef.current = null;
    link?.stop();
    setLinkPhase('off');
    setO5Pending(false);
    if (routeRef.current === 'o5' && useInteractionSessionStore.getState().status !== 'idle') void endSession();
  }, []);

  const start = useCallback(() => {
    if (linkRef.current !== null || useInteractionSessionStore.getState().status !== 'idle') return;
    const token = ++tokenRef.current;
    routeRef.current = undefined;
    setRoute(undefined);
    setNotice(null);
    setView(EMPTY_CUA_VIEW);
    setLinkPhase('checking');
    void (async () => {
      let blocker: string | undefined;
      let nextRoute: CuaRoute = 'asr';
      try {
        const status = await fetchCuaStatus();
        nextRoute = status.route;
        blocker = cuaStartBlocker(status);
        if (blocker !== undefined && cuaMissingPermissions(status).length > 0) {
          // 缺关键权限（辅助功能 / 屏幕录制）：先弹系统授权框，再查一次状态
          try {
            await requestCuaPermissions();
            const after = await fetchCuaStatus();
            nextRoute = after.route;
            blocker = cuaStartBlocker(after);
          } catch {
            // 请求失败就沿用原来的拦截原因
          }
        }
      } catch (cause) {
        blocker = cause instanceof Error && cause.message !== '' ? cause.message : statusUnavailableRef.current;
      }
      if (token !== tokenRef.current) return;
      if (blocker !== undefined) {
        setLinkPhase('off');
        setNotice(blocker);
        return;
      }
      routeRef.current = nextRoute;
      setRoute(nextRoute);
      if (nextRoute === 'o5') {
        setLinkPhase('off');
        setO5Pending(true);
        // o5 路线（Freefall：O5 实时听 + 看屏幕直接控制）：这个模式没有口播，不静音（要听指令）、
        // 工具调用必须开（act / find / check / say / draw 由 core 插件在本地执行）、必须开视频（让 O5 看到屏幕）
        await startSession({ surface: 'cua', muteOnConnect: false, fc: true, video: true });
        if (token === tokenRef.current) setO5Pending(false);
        // 连接途中点了停止（stop 时 store 可能还没离开 idle）：连上了就收掉
        else if (useInteractionSessionStore.getState().status !== 'idle') void endSession();
        return;
      }
      const link = new CuaAudioLink({
        onEvent: (event) => setView((current) => reduceCuaEvent(current, event)),
        onPhase: (next, reason) => {
          if (linkRef.current !== link) return;
          if (next === 'off') linkRef.current = null;
          setLinkPhase(next);
          if (reason !== undefined) setNotice(reason);
        },
        deviceId: () => useInteractionSessionStore.getState().micDeviceId,
      });
      linkRef.current = link;
      link.start();
    })();
  }, []);

  const cancel = useCallback(() => {
    if (linkRef.current !== null) linkRef.current.cancel();
    else stop();
  }, [stop]);

  const sendText = useCallback((text: string): boolean => {
    if (linkRef.current !== null) return linkRef.current.text(text);
    if (routeRef.current === 'o5' && useInteractionSessionStore.getState().status !== 'idle') return useInteractionSessionStore.getState().sendText(text);
    return false;
  }, []);

  const dismissNotice = useCallback(() => setNotice(null), []);

  // 模式关掉（切回语音对话）/ 卸载：结束本模式开着的通道或会话
  useEffect(() => {
    if (!enabled) return undefined;
    return () => {
      const link = linkRef.current;
      linkRef.current = null;
      link?.stop();
      tokenRef.current += 1;
      if (routeRef.current === 'o5' && useInteractionSessionStore.getState().status !== 'idle') void endSession();
      routeRef.current = undefined;
      setLinkPhase('off');
      setO5Pending(false);
      setView(EMPTY_CUA_VIEW);
      setNotice(null);
    };
  }, [enabled]);

  // 气泡收起：告一段落后 bubbleSeconds 秒；新事件到达（视图换对象）重新计时
  const settled = cuaViewSettled(view);
  useEffect(() => {
    if (!settled || !cuaViewHasContent(view)) return undefined;
    const timer = window.setTimeout(() => setView(EMPTY_CUA_VIEW), bubbleSeconds * 1000);
    return () => window.clearTimeout(timer);
  }, [view, settled, bubbleSeconds]);

  useEffect(() => {
    if (notice === null) return undefined;
    const timer = window.setTimeout(() => setNotice(null), Math.max(NOTICE_MIN_MS, bubbleSeconds * 1000));
    return () => window.clearTimeout(timer);
  }, [notice, bubbleSeconds]);

  return { phase, route, view, notice, dismissNotice, start, stop, cancel, sendText };
}
