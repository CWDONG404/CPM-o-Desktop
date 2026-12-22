/**
 * 新会话偏好（开始页选项，localStorage 持久化）：通道勾选（文本/语音/视频/工具调用）、
 * 视频来源、记忆空间、权限档位、进入后先静音、提示词语种。
 * 映射：视频勾选 → session.start.video（mode=video）；工具调用 → session.start.fc；
 * 记忆空间 → session.start.memoryNamespace；文本 → 是否展示打字输入框（文本通道）；
 * 语种 → session.start.locale（'auto' = 跟随界面语言发它的 Intl 标签；指定语种发它的 tag；规则见 utils/promptLanguages.sessionPromptLocale）。
 */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { VideoSource } from '@cpmo/protocol';
import { useLocaleStore } from '../i18n/locale';
import { getMessages, useMessages } from '../i18n/messages';
import type { PromptLanguagePref } from '../utils/promptLanguages';

export type PermissionTier = 'cautious' | 'standard' | 'hands-off';

/** 公放回声消除偏好：auto=仅检测到外放回声风险时自动启用（缺省）、on=始终开、off=关闭。 */
export type EchoCancelPref = 'auto' | 'on' | 'off';

export interface PermissionTierOption {
  value: PermissionTier;
  label: string;
  brief: string;
  detail: string;
  /** 内部策略标签（confirm=all / risky / none），不翻译。 */
  tag: string;
}

/** 按当前界面语言的权限档位选项（开始页 / 设置 › 权限 / 引导偏好步共用）。 */
export function usePermissionTiers(): PermissionTierOption[] {
  const m = useMessages().common.permissionTiers;
  return [
    { value: 'cautious', tag: 'confirm=all', ...m.cautious },
    { value: 'standard', tag: 'confirm=risky', ...m.standard },
    { value: 'hands-off', tag: 'confirm=none', ...m.handsOff },
  ];
}

/** 共同记忆的命名（memory.namespace 配置缺省值 'default'）。 */
export const SHARED_MEMORY_NAMESPACE = 'default';

export interface SessionPrefs {
  text: boolean;
  /** 前台只看截断文字时，是否把原始全文经 Fork 留给后台任务。 */
  shareFullTextWithBackground: boolean;
  video: boolean;
  fc: boolean;
  videoSource: VideoSource;
  /** 记忆空间（'default'=共同记忆；其它=独立域）。 */
  memoryNamespace: string;
  /** 用过的独立记忆空间（下拉复用）。 */
  memoryNamespaces: string[];
  permission: PermissionTier;
  muteOnConnect: boolean;
  /** 公放回声消除（软件 AEC，保留打断）：auto（缺省）/ on / off。 */
  echoCancel: EchoCancelPref;
  /** 提示词语种：'auto' = 跟随界面语言（默认）；其余 = 语种 tag（zh-CN / en-US / 自定义）。 */
  promptLanguage: PromptLanguagePref;
  set<K extends keyof SessionPrefValues>(key: K, value: SessionPrefValues[K]): void;
  rememberNamespace(namespace: string): void;
}
export type SessionPrefValues = Omit<SessionPrefs, 'set' | 'rememberNamespace'>;

export const useSessionPrefs = create<SessionPrefs>()(
  persist(
    (set) => ({
      text: true,
      shareFullTextWithBackground: true,
      video: false,
      fc: true,
      videoSource: 'camera',
      memoryNamespace: SHARED_MEMORY_NAMESPACE,
      memoryNamespaces: [],
      permission: 'standard',
      muteOnConnect: false,
      echoCancel: 'auto',
      promptLanguage: 'auto',
      set: (key, value) => set({ [key]: value } as Partial<SessionPrefValues>),
      rememberNamespace: (namespace) =>
        set((state) => ({
          memoryNamespace: namespace,
          memoryNamespaces:
            namespace === SHARED_MEMORY_NAMESPACE || state.memoryNamespaces.includes(namespace)
              ? state.memoryNamespaces
              : [...state.memoryNamespaces, namespace].slice(-8),
        })),
    }),
    { name: 'cpm-admin.session-prefs' },
  ),
);

/** 本次会话请求摘要（开始页实时显示：mode=audio|video · fc=on|off）。 */
export function describeRequest(prefs: Pick<SessionPrefValues, 'video' | 'fc'>): string {
  return `mode=${prefs.video ? 'video' : 'audio'} · fc=${prefs.fc ? 'on' : 'off'}`;
}

/** 通道组合的展示名（对话头部 / 侧栏摘要）。 */
export function describeChannels(prefs: Pick<SessionPrefValues, 'text' | 'video' | 'fc'>): string {
  // 纯函数：同步按当前界面语言取词（调用组件订阅了 useMessages 时随语言切换重算）
  const channels = getMessages(useLocaleStore.getState().locale).shell.channels;
  const parts = [prefs.text ? channels.text : null, channels.voice, prefs.video ? channels.video : null].filter((item): item is string => item !== null);
  return `${parts.join('+')}${prefs.fc ? ` · ${channels.toolCalls}` : ''}`;
}
