/**
 * 语音模型链路状态 hook：读配置（o5-adapter 端点）+ 当前会话（session.state），交给纯函数判定。
 * 判定与措辞在 store/voiceLink.ts（有单测）；这里只负责取数。
 */
import { useConfig } from './useConfig';
import { selectFollowingElsewhere, useInteractionSessionStore } from '../store/interactionSession';
import { isStoppableDelegation } from '../store/taskStop';
import { deriveVoiceLink, voiceLinkQueueCancelable, type VoiceLinkInfo } from '../store/voiceLink';

export {
  deriveVoiceLink,
  voiceLinkDotColor,
  voiceLinkLabel,
  voiceLinkNeedsAttention,
  voiceLinkQueueCancelable,
  voiceLinkSourceLabel,
  voiceLinkTag,
  type VoiceLinkInfo,
  type VoiceLinkPhase,
  type VoiceLinkState,
} from '../store/voiceLink';

export function useVoiceLink(): VoiceLinkInfo {
  const { data } = useConfig('o5-adapter');
  const status = useInteractionSessionStore((state) => state.status);
  const session = useInteractionSessionStore((state) => state.session);
  // 跟随态只取布尔：followed 换对象不该让链路状态的各个消费方（侧栏 / 状态条 / 会话舱 / 对话页）重渲染
  const following = useInteractionSessionStore(selectFollowingElsewhere);
  const field = (key: string): unknown => data?.fields.find((item) => item.key === key)?.value;
  const text = (key: string): string => (typeof field(key) === 'string' ? (field(key) as string) : '');
  return deriveVoiceLink({
    configLoaded: data !== undefined,
    backendWsUrl: text('backendWsUrl'),
    dialect: text('dialect'),
    // A following window has no local socket, but displays the owner's live model state.
    status: following ? 'connected' : status,
    session,
  });
}

/**
 * 排队提示旁的「取消排队」（对话页状态条 / 会话舱排队行共用）：能不能给（voiceLinkQueueCancelable——会话切换中排的队、
 * 有后台任务在跑时不给）+ 动作（结束这次会话：先发 session.end 再断开，服务端关掉模型连接，网关随之取消这次排队）。
 */
export function useQueueCancel(link: VoiceLinkInfo): { cancelable: boolean; cancel: () => void } {
  const disconnect = useInteractionSessionStore((state) => state.disconnect);
  const rotating = useInteractionSessionStore((state) => state.rotation?.phase === 'cutting');
  // 与结束弹窗 / 会话舱「断开」同口径的进行中委派数（selector 只回数字，不触发多余重渲染）
  const runningTasks = useInteractionSessionStore((state) => state.delegations.filter((item) => isStoppableDelegation(item.status)).length);
  return { cancelable: voiceLinkQueueCancelable(link, { rotating, runningTasks }), cancel: () => disconnect() };
}
