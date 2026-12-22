/**
 * 交互会话 hook（§11.5）：全局 store 的薄读取层。
 *
 * 会话的 WS/采集/播放全部承载在 store/interactionSession（app 级单例）——
 * 本 hook 只是订阅入口，组件挂卸不影响会话生命周期（路由切换不断流）；
 * 断开仅由用户点「断开」或服务端关闭触发。
 * 类型与常量原样转出，历史消费方（WorkspacePage/ActivityStream 等）零迁移成本。
 */
import {
  useInteractionSessionStore,
  type InteractionSessionState,
} from '../store/interactionSession';

export {
  UNITS_WINDOW,
  type InteractionStatus,
  type TranscriptEntry,
} from '../store/interactionSession';

export type UseInteractionSessionResult = InteractionSessionState;

export function useInteractionSession(): UseInteractionSessionResult {
  return useInteractionSessionStore();
}
