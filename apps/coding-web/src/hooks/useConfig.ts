/**
 * 读一个配置面（只读；外观 appearance 用）。写配置在管理界面里做，这里不提供。
 */
import { useQuery } from '@tanstack/react-query';
import { fetchConfigNamespace } from '../api/admin';

const QUERY_KEY_CONFIG = 'config';

export function configQueryKey(namespace: string): readonly [string, string] {
  return [QUERY_KEY_CONFIG, namespace];
}

export function useConfig(namespace: string) {
  return useQuery({ queryKey: configQueryKey(namespace), queryFn: () => fetchConfigNamespace(namespace) });
}
