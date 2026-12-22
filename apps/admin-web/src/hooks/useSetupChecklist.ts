/**
 * 就绪清单数据 hook：体检接口（/health/precheck，30 秒一次）→ deriveSetupSummary（文案按当前语言）。
 * 开始页（必需项提示 + 自动进引导判定）、设置弹窗清单卡、引导收尾页共用同一 query key（与设置页右栏就绪体检同缓存）。
 * 切换界面语言时让体检失效重拉一次：服务端按 Accept-Language 回 label / detail / action.label，清单里的服务端原文随之换语言。
 * 语音模型行的标题按前台运行协议（useVoiceDialect：gpt-live →「语音模型（GPT-Live）」）。
 * 另把体检全量项原样带出（items；体检还没到为 undefined）：就绪中心抽屉按全量项一项一行，与清单同一份缓存。
 */
import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchHealthPrecheck } from '../api/admin';
import type { HealthPrecheckItem } from '../types/api';
import { deriveSetupSummary, type SetupSummary } from '../components/setup/setupModel';
import { useLocale } from '../i18n/locale';
import { useMessages } from '../i18n/messages';
import { useVoiceDialect } from './useVoiceDialect';

export const PRECHECK_QUERY_KEY = ['health', 'precheck'] as const;
const PRECHECK_REFRESH_MS = 30_000;

export interface SetupChecklistData extends SetupSummary {
  /** 体检全量项（服务端顺序；还没到为 undefined）。 */
  items: HealthPrecheckItem[] | undefined;
  refetch: () => void;
  isFetching: boolean;
  error: unknown;
}

export function useSetupChecklist(options: { refetchInterval?: number | false } = {}): SetupChecklistData {
  const m = useMessages();
  const locale = useLocale();
  const queryClient = useQueryClient();
  const precheck = useQuery({
    queryKey: PRECHECK_QUERY_KEY,
    queryFn: fetchHealthPrecheck,
    refetchInterval: options.refetchInterval ?? PRECHECK_REFRESH_MS,
    retry: false,
  });
  // 语言变了才失效（首帧不动；用 ref 记上次语言，StrictMode 重跑 effect 也不会多拉一次）
  const lastLocale = useRef(locale);
  useEffect(() => {
    if (lastLocale.current === locale) return;
    lastLocale.current = locale;
    void queryClient.invalidateQueries({ queryKey: PRECHECK_QUERY_KEY });
  }, [locale, queryClient]);
  const voiceDialect = useVoiceDialect();
  const summary = deriveSetupSummary(precheck.data?.items, m.setup, { voiceDialect });
  return { ...summary, items: precheck.data?.items, refetch: () => void precheck.refetch(), isFetching: precheck.isFetching, error: precheck.error };
}
