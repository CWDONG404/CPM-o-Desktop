/** 全局 TanStack QueryClient（独立模块：store 与 main 都从这里取，避免 store → main 的环形导入）。 */
import { QueryClient } from '@tanstack/react-query';

export const queryClient = new QueryClient();

if (import.meta.env.DEV && typeof window !== 'undefined') {
  // 开发调试口（同 __cpmSettingsModal 等）：控制台里手动失效 / 播种查询，界面走查时注入假数据用
  (window as unknown as Record<string, unknown>).__cpmQueryClient = queryClient;
}
