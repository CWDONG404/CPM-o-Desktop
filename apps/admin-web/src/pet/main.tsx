/**
 * 桌宠页入口（pet.html → 本文件；契约 docs/desktop-pet.md §7）。
 * - 渲染前装上壳桥（window.__cpmPet：壳一 eval 就要有）与桌面桥（气泡里的外链交给系统浏览器）；
 * - 主面板设置页改了桌宠配置没有推送通道：pet 配置查询按 5 秒间隔刷新（桌宠窗口不抢焦点，focus 触发的刷新指望不上；
 *   桌宠窗口常驻可见，后台也照常轮询——间隔从 3 秒放宽到 5 秒，摊到空闲 CPU 上是净减负）；
 * - 不用 StrictMode：pixi / Live2D 舞台初始化有真实副作用，双挂载会竞态。
 */
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { message } from 'antd';
import { ApiError } from '../api/http';
import { installDesktopBridge } from '../desktop/bridge';
import { queryClient } from '../queryClient';
import { PetApp } from './PetApp';
import { getPetShell } from './shell';
import { installNoAutoCapitalize } from '../utils/noAutoCapitalize';
import { loadCustomLocales } from '../i18n/customLocales';
import './styles.css';

getPetShell();
void installDesktopBridge();
void loadCustomLocales();
// 桌宠文本框同样不要系统自动首字母大写 / 纠错
installNoAutoCapitalize();

queryClient.setQueryDefaults(['config', 'pet'], {
  refetchInterval: 5_000,
  refetchIntervalInBackground: true,
  // 旧服务端没有 pet 配置（404）就别反复重试，直接按契约默认值显示
  retry: (failureCount, error) => !(error instanceof ApiError && error.status === 404) && failureCount < 2,
});
// store 里的提示（扬声器不可用等）在小窗口里收着点
message.config({ top: 8, maxCount: 2 });

const root = document.getElementById('root');
if (root !== null) {
  createRoot(root).render(
    <QueryClientProvider client={queryClient}>
      <PetApp />
    </QueryClientProvider>,
  );
}
