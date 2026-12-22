import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { queryClient } from './queryClient';
import { App } from './App';
import { installAppearance } from './theme/appearance';
import { AppearanceConfigProvider, AppearanceSync } from './theme/AppearanceProvider';
import { GlassLayer } from './theme/GlassLayer';
import './index.css';
import './theme/glass.css';
import { ROUTER_BASENAME } from './adminLink';

// 外观（标准 / 液态玻璃 + 配色）：与管理界面同一份配置（/api/v1/config/appearance），渲染前先写到 <html>
installAppearance();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppearanceConfigProvider>
      <QueryClientProvider client={queryClient}>
        <AppearanceSync />
        <BrowserRouter basename={ROUTER_BASENAME}>
          <App />
        </BrowserRouter>
        <GlassLayer />
      </QueryClientProvider>
    </AppearanceConfigProvider>
  </React.StrictMode>,
);
