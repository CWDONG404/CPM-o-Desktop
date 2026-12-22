/**
 * 能不能开始（coding 前台自己的口径，不用管理界面的就绪清单）：
 * - 语音模型：体检（/health/precheck，30 秒一次）里 o5-adapter 这项不是 fail；
 * - coding agent：/coding/front 里至少有一个启用中的 agent 档位。
 * 任务模型（brain）在这里不需要——本界面发起的会话，委派一律交给 coding agent。
 * blocking = 缺的项（标题 + 管理界面里的设置位置，点「去设置」新标签页打开）。
 */
import { useQuery } from '@tanstack/react-query';
import type { CodingFrontState } from '@cpmo/protocol';
import { fetchHealthPrecheck } from '../api/admin';
import type { HealthPrecheckItem } from '../types/api';
import { useMessages } from '../i18n/messages';
import { useCoding } from '../store/coding';

export const PRECHECK_QUERY_KEY = ['health', 'precheck'] as const;
const PRECHECK_REFRESH_MS = 30_000;
const VOICE_SETTINGS = '/settings?ns=o5-adapter&field=backendWsUrl';
const AGENT_SETTINGS = '/capabilities?tab=agents';

export interface BlockingRow {
  key: 'voice' | 'agent';
  title: string;
  /** 管理界面里的路径。 */
  href: string;
}

export interface Readiness {
  /** 体检与 coding 状态都到了。 */
  loaded: boolean;
  blocking: BlockingRow[];
}

/** 纯函数：体检项 + coding 状态 → 缺的项（单测直接调）。 */
export function deriveReadiness(items: HealthPrecheckItem[] | undefined, front: CodingFrontState | null, titles: { voice: string; agent: string }): Readiness {
  const blocking: BlockingRow[] = [];
  const voice = items?.find((item) => item.key === 'o5-adapter');
  if (voice !== undefined && voice.status === 'fail') blocking.push({ key: 'voice', title: titles.voice, href: voice.action?.href ?? VOICE_SETTINGS });
  if (front !== null && front.profiles.length === 0) blocking.push({ key: 'agent', title: titles.agent, href: AGENT_SETTINGS });
  return { loaded: items !== undefined && front !== null, blocking };
}

export function useReadiness(): Readiness {
  const words = useMessages().coding.readiness;
  const precheck = useQuery({ queryKey: PRECHECK_QUERY_KEY, queryFn: fetchHealthPrecheck, refetchInterval: PRECHECK_REFRESH_MS, retry: false });
  const front = useCoding((state) => state.front);
  return deriveReadiness(precheck.data?.items, front, { voice: words.voiceModel, agent: words.codingAgent });
}
