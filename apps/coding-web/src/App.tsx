/**
 * Coding 前台（独立界面）路由：只有两条——/（语音区）与 /coding/:sessionId（语音区 + 右侧该 agent 会话抽屉）。
 * 设置、诊断、任务等都在管理界面（adminLink.ts），这里不重复。
 */
import { useEffect } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { Shell } from './layout/Shell';
import FrontDoorPage from './pages/FrontDoorPage';
import { usePromptSync } from './hooks/usePromptSync';
import { useCodingSync } from './hooks/useCodingSync';
import { AppLocaleProvider } from './i18n/AppLocaleProvider';
import { applyLocaleUrlPreset } from './i18n/locale';

function MainApp() {
  // 待回应卡片（提问 / 授权）同步：中间与抽屉里的 PromptCard 都读这个队列
  usePromptSync();
  // 工作区 / agent 会话（coding.event）同步 + 需要你时的系统通知
  useCodingSync();
  useEffect(() => {
    applyLocaleUrlPreset();
  }, []);
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<FrontDoorPage />} />
        <Route path="/coding/:sessionId" element={<FrontDoorPage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Shell>
  );
}

export function App() {
  return (
    <AppLocaleProvider>
      <MainApp />
    </AppLocaleProvider>
  );
}
