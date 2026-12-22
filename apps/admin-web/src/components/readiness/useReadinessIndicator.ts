/**
 * 侧栏状态点的数据 hook：语音链路（useVoiceLink）+ 体检缓存（与就绪中心 / 就绪清单 / 开始页同一 query key）
 * + 账户提供方对缺项的说法（ext/account 的 keyBlock 挂点，没装提供方时恒 undefined）→ readinessIndicator。
 *
 * 体检这里不自己轮询：体检要等子智能体 CLI 版本探测（服务端最多 2.5 秒），侧栏常驻再加一路 30 秒轮询不划算。
 * 所以只在缓存里没有时拉一次（应用启动），之后靠别处——开始页 / 就绪中心 / 设置「模型与端点」的 30 秒轮询，
 * 以及各处保存后的 invalidate——刷新同一份缓存；这里 staleTime 放长、不随窗口聚焦重拉。
 */
import { useQuery } from '@tanstack/react-query';
import { fetchHealthPrecheck } from '../../api/admin';
import { PRECHECK_QUERY_KEY } from '../../hooks/useSetupChecklist';
import { useVoiceDialect } from '../../hooks/useVoiceDialect';
import { useVoiceLink } from '../../hooks/useVoiceLink';
import { useAccountKeyBlock } from '../../ext/account';
import { useMessages } from '../../i18n/messages';
import { blockingSetupRows, deriveSetupSummary } from '../setup/setupModel';
import { readinessIndicator, type ReadinessIndicator } from './readinessModel';

/** 侧栏这一路体检观察者的新鲜期（过期也不自己定时重拉，只在下次挂载时补拉）。 */
const INDICATOR_STALE_MS = 5 * 60_000;

export function useReadinessIndicator(): ReadinessIndicator {
  const m = useMessages();
  const link = useVoiceLink();
  const voiceDialect = useVoiceDialect();
  const precheck = useQuery({
    queryKey: PRECHECK_QUERY_KEY,
    queryFn: fetchHealthPrecheck,
    retry: false,
    staleTime: INDICATOR_STALE_MS,
    refetchOnWindowFocus: false,
  });
  const summary = precheck.data !== undefined ? deriveSetupSummary(precheck.data.items, m.setup, { voiceDialect }) : undefined;
  // 账户提供方对「必需项没就绪」的专门说法（与开始页同一句）：没装提供方时恒 undefined，照通用那句
  const keyBlock = useAccountKeyBlock(summary !== undefined ? blockingSetupRows(summary) : []);
  return readinessIndicator(link, summary, m, { ...(keyBlock !== undefined ? { keyBlock } : {}) });
}
