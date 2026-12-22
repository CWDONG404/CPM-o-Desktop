/**
 * 开始页「开始说话」的纯决策（pages/StartPage.tsx 用；可单测）：
 * - startConnectOptions：开始页偏好 + 下一个会话的分组 → connect 选项（记忆空间只在不是共同记忆时带，分组只在不是默认分组时带）；
 * - effectiveStartGroupId：store/newSessionGroup 里记的分组此刻还在不在（被删掉 → 默认分组；分组列表还没取到 → 照记的走，服务端会回落）。
 */
import type { SessionGroupItem } from '@cpmo/protocol';
import { DEFAULT_SESSION_GROUP_ID } from '../../api/sessions';
import type { ConnectOptions } from '../../store/interactionSession';
import { SHARED_MEMORY_NAMESPACE, type SessionPrefValues } from '../../store/sessionPrefs';

export type StartPrefs = Pick<SessionPrefValues, 'muteOnConnect' | 'video' | 'fc' | 'shareFullTextWithBackground' | 'memoryNamespace'>;

/** 开始页偏好 + 分组 → connect 选项（纯函数）。 */
export function startConnectOptions(prefs: StartPrefs, groupId: string): ConnectOptions {
  return {
    muteOnConnect: prefs.muteOnConnect,
    video: prefs.video,
    fc: prefs.fc,
    shareFullTextWithBackground: prefs.shareFullTextWithBackground,
    ...(prefs.memoryNamespace !== SHARED_MEMORY_NAMESPACE ? { memoryNamespace: prefs.memoryNamespace } : {}),
    ...(groupId !== DEFAULT_SESSION_GROUP_ID ? { groupId } : {}),
  };
}

/**
 * 记的分组此刻是否还有效：默认分组恒有效；分组列表没取到（加载中 / 失败）时照记的走（服务端对不存在的分组回落默认分组）；
 * 取到了却不在列表里（刚被删）→ 默认分组。
 */
export function effectiveStartGroupId(groupId: string, groups: readonly SessionGroupItem[] | undefined): string {
  if (groupId === DEFAULT_SESSION_GROUP_ID || groups === undefined) return groupId;
  return groups.some((group) => group.id === groupId) ? groupId : DEFAULT_SESSION_GROUP_ID;
}
