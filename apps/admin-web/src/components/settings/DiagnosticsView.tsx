/**
 * 观测页渲染层（独立路由 /diagnostics/<page>，pages/DiagnosticsPage 用）：原开发者控制台的各观测页（pages/dev/*）按 page key lazy 装载，
 * 页面组件自带 PageHeader，原样渲染（标题块由 settings-modal.css 在独立页里隐藏，PageFrame 给本地化标题）；接口文档走 ApiDocsPanel。
 */
import { Suspense, lazy, type LazyExoticComponent } from 'react';
import { Spin } from 'antd';
import { ApiDocsPanel } from './ApiDocsPanel';
import type { DiagPageKey } from './settingsSections';

type ObservePageKey = Exclude<DiagPageKey, 'api-docs'>;

const PAGES: Record<ObservePageKey, LazyExoticComponent<() => JSX.Element | null>> = {
  topology: lazy(() => import('../../pages/dev/TopologyPage')),
  monitoring: lazy(() => import('../../pages/dev/MonitoringPage')),
  interaction: lazy(() => import('../../pages/dev/InteractionPage')),
  trace: lazy(() => import('../../pages/dev/TracePage')),
  sessions: lazy(() => import('../../pages/dev/SessionsPage')),
  executor: lazy(() => import('../../pages/dev/ExecutorPage')),
  bus: lazy(() => import('../../pages/dev/BusPage')),
};

export function DiagnosticsView({ page }: { page: DiagPageKey }) {
  if (page === 'api-docs') return <ApiDocsPanel />;
  const Page = PAGES[page];
  return (
    <div className="cpm-settings-diagnostics" data-page={page} style={{ minWidth: 0 }}>
      <Suspense fallback={<Spin style={{ display: 'block', margin: '60px auto' }} />}>
        <Page key={page} />
      </Suspense>
    </div>
  );
}
