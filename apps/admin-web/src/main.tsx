import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from './queryClient';
import { BrowserRouter } from 'react-router-dom';
import { App } from './App';
import { installDesktopBridge } from './desktop/bridge';
import { installMenuLocaleReporter } from './desktop/menuLocale';
import { installAppearance } from './theme/appearance';
import { AppearanceConfigProvider, AppearanceSync } from './theme/AppearanceProvider';
import { GlassLayer } from './theme/GlassLayer';
import { installNoAutoCapitalize } from './utils/noAutoCapitalize';
import { loadCustomLocales } from './i18n/customLocales';
// 标题字体霞鹜文楷（FONT_DISPLAY）随包打包：按 unicode-range 分片，页面用到哪片才从本地 assets 加载，不走外网、不要用户装字体
import 'lxgw-wenkai-webfont/lxgwwenkai-regular.css';
import 'lxgw-wenkai-webfont/lxgwwenkai-bold.css';
import './index.css';
import './theme/glass.css';

// 外观（标准 / 液态玻璃）：渲染前读首帧缓存与已注入的壳状态、挂壳事件与系统偏好监听，立即写到 <html>
installAppearance();

// 所有输入框关掉系统的自动首字母大写 / 纠错 / 拼写检查（填 Token、URL、命令时首字母会被改大写）
installNoAutoCapitalize();

// 桌面客户端（WKWebView）：取一次应用信息，桌面模式下接管 window.open / 外链点击 → 系统浏览器
void installDesktopBridge();

// 桌面客户端：把界面语言报给壳，原生菜单（菜单栏 + 桌宠右键菜单）跟着切（zh / en；浏览器里 no-op）
installMenuLocaleReporter();

// 先发起自定义语言包加载（渲染前进入 loading 状态，?lang=<自定义码> 可待定到加载完成；结果由 AppLocaleProvider 响应）
void loadCustomLocales();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppearanceConfigProvider>
      <QueryClientProvider client={queryClient}>
        <AppearanceSync />
        <BrowserRouter>
          <App />
        </BrowserRouter>
        <GlassLayer />
      </QueryClientProvider>
    </AppearanceConfigProvider>
  </React.StrictMode>,
);
