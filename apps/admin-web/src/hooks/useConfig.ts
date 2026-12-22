/**
 * 配置中心共享 hooks（复用纪律：服务端数据统一走 TanStack Query，
 * 所有配置页共用这一套，不为每个模块手写请求逻辑）。
 *
 * 界面语言：注册表返回的 namespace / 字段文案是服务端原文（中文），这里用 select 按当前语言套上覆盖层
 * （i18n/config），所有消费方（设置页、通用表单、说明栏、引导向导）自动得到本地化文案；写入路径不受影响。
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  checkConfigNamespace,
  fetchConfigHistory,
  fetchConfigNamespace,
  fetchConfigRegistry,
  updateConfigNamespace,
} from '../api/admin';
import { localizeDescriptor, localizeDescriptors } from '../i18n/config';
import { useLocale } from '../i18n/locale';

const QUERY_KEY_CONFIG = 'config';
const QUERY_KEY_REGISTRY = [QUERY_KEY_CONFIG, 'registry'] as const;

/** 单个配置面的 query key（useConfig 同一份缓存；要在写之前强制取最新值时给 queryClient.fetchQuery 用）。 */
export function configQueryKey(namespace: string): readonly [string, string] {
  return [QUERY_KEY_CONFIG, namespace];
}

export function useConfigRegistry() {
  const locale = useLocale();
  return useQuery({ queryKey: QUERY_KEY_REGISTRY, queryFn: fetchConfigRegistry, select: (data) => localizeDescriptors(data, locale) });
}

export function useConfig(namespace: string) {
  const locale = useLocale();
  return useQuery({
    queryKey: configQueryKey(namespace),
    queryFn: () => fetchConfigNamespace(namespace),
    select: (data) => localizeDescriptor(data, locale),
  });
}

export function useConfigHistory(namespace: string, enabled: boolean) {
  return useQuery({
    queryKey: [QUERY_KEY_CONFIG, namespace, 'history'],
    queryFn: () => fetchConfigHistory(namespace),
    enabled,
  });
}

/** 保存成功后失效该 namespace 与 registry（各处视图同步刷新）。 */
export function useConfigMutation(namespace: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (values: Record<string, unknown>) => updateConfigNamespace(namespace, values),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: [QUERY_KEY_CONFIG] });
    },
  });
}

/** 连通性真检测 mutation（不触发配置缓存失效——检测不改数据）。 */
export function useConfigCheck(namespace: string) {
  return useMutation({
    mutationFn: (values?: Record<string, unknown>) => checkConfigNamespace(namespace, values),
  });
}
