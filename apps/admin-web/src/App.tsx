import { Suspense, lazy, useEffect, type ReactNode } from 'react';
import { Spin } from 'antd';
import { Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { AppShell } from './layout/AppShell';
import { SessionDock } from './components/session/SessionDock';
import { CanvasModal } from './components/canvas/CanvasModal';
import { UpdateNotice } from './components/UpdateNotice';
import { InstallerCleanupNotice } from './components/InstallerCleanupNotice';
import { accountRoutes } from './ext/account';
import { PhotoShutterOverlay } from './components/photos/PhotoShutterOverlay';
import { CameraTroubleNotice } from './components/camera/CameraTroubleNotice';
import { MicTroubleNotice } from './components/microphone/MicTroubleNotice';
import { usePromptSync } from './hooks/usePromptSync';
import { useCanvasSync } from './hooks/useCanvasSync';
import { useTaskStatusSync } from './hooks/useTaskStatusSync';
import { useInteractionLive } from './hooks/useInteractionLive';
import { useAgentRunSync } from './hooks/useAgentRunSync';
import { applyOnboardingUrlPreset } from './store/onboarding';
import { AppLocaleProvider } from './i18n/AppLocaleProvider';
import { applyLocaleUrlPreset } from './i18n/locale';
import SettingsDeepLink from './pages/SettingsDeepLink';
import { DEFAULT_DIAG_PAGE, DIAGNOSTICS_PATH, diagnosticsPath } from './components/settings/settingsSections';

const StartPage = lazy(() => import('./pages/StartPage'));
const ChatPage = lazy(() => import('./pages/ChatPage'));
const SessionReplayPage = lazy(() => import('./pages/SessionReplayPage'));
const TasksPage = lazy(() => import('./pages/TasksPage'));
const TaskDetailPage = lazy(() => import('./pages/TaskDetailPage'));
const ArtifactsPage = lazy(() => import('./pages/ArtifactsPage'));
const CanvasTemplatesPage = lazy(() => import('./pages/CanvasTemplatesPage'));
const MemoryPage = lazy(() => import('./pages/MemoryPage'));
const ToolsPage = lazy(() => import('./pages/ToolsPage'));
const RulesPage = lazy(() => import('./pages/RulesPage'));
const DiagnosticsPage = lazy(() => import('./pages/DiagnosticsPage'));
const OnboardingPage = lazy(() => import('./pages/OnboardingPage'));

/**
 * 旧路由 → 新落点（外部书签 / 拓扑能力卡 / 旧文档链接兼容）。
 * 设置已是弹窗：配置面走 /settings?ns=…（SettingsDeepLink 接管：在当前页面上方弹出并定位）；
 * 原开发者控制台 / 设置里的观测页是独立路由 /diagnostics/<page>。原始 query（如拓扑页的 ?node=）原样带过去。
 */
const LEGACY_ROUTES: Record<string, string> = {
  '/workspace': '/chat',
  '/dashboard': '/settings?g=models',
  '/monitoring': diagnosticsPath('monitoring'),
  '/interaction': diagnosticsPath('interaction'),
  '/trace': diagnosticsPath('trace'),
  '/sessions': diagnosticsPath('sessions'),
  '/executor': diagnosticsPath('executor'),
  '/topology': diagnosticsPath('topology'),
  '/bus': diagnosticsPath('bus'),
  '/model/foreground': '/settings?ns=o5-adapter',
  '/model/brain': '/settings?ns=brain',
  '/tools': '/capabilities',
  '/rules': '/automation',
  '/dev': '/settings?g=diagnostics',
};

/** /dev/:tab → 新落点（tab 未知时落设置的诊断组）。 */
const LEGACY_DEV_TABS: Record<string, string> = {
  dashboard: '/settings?g=models',
  monitoring: diagnosticsPath('monitoring'),
  interaction: diagnosticsPath('interaction'),
  trace: diagnosticsPath('trace'),
  sessions: diagnosticsPath('sessions'),
  executor: diagnosticsPath('executor'),
  topology: diagnosticsPath('topology'),
  bus: diagnosticsPath('bus'),
  foreground: '/settings?ns=o5-adapter',
  brain: '/settings?ns=brain',
  tasks: '/tasks',
};

/** 把原始 query 合并进目标（目标自带的参数优先）。 */
export function mergeLegacyTarget(target: string, search: string): string {
  const [path, targetQuery = ''] = target.split('?');
  const params = new URLSearchParams(search);
  for (const [key, value] of new URLSearchParams(targetQuery)) params.set(key, value);
  const query = params.toString();
  return `${path}${query === '' ? '' : `?${query}`}`;
}

function LegacyRedirect({ to }: { to: string }) {
  const location = useLocation();
  return <Navigate to={mergeLegacyTarget(to, location.search)} replace />;
}

function LegacyDevRedirect() {
  const { tab } = useParams();
  const location = useLocation();
  const target = tab !== undefined ? (LEGACY_DEV_TABS[tab] ?? LEGACY_ROUTES['/dev']!) : LEGACY_ROUTES['/dev']!;
  return <Navigate to={mergeLegacyTarget(target, location.search)} replace />;
}

/** 沿用旧实现的页面：给一个可滚动内容区（新壳主区自身不滚动）。 */
function Scroll({ children }: { children: ReactNode }) {
  return <div style={{ height: '100%', overflowY: 'auto', padding: '20px 32px 24px' }}>{children}</div>;
}

/**
 * 顶层：账户提供方可以要几条**不套应用外壳**的独立路由（例：登录回跳结果页，在系统浏览器里打开）——
 * 它们不挂侧栏、会话同步、设置弹窗与各种全局提示。没有提供方时这组路由为空（accountRoutes()），
 * 所有路径都进 MainApp（外壳 + 页面路由）。
 */
export function App() {
  return (
    <AppLocaleProvider>
      <Routes>
        {accountRoutes()}
        <Route path="*" element={<MainApp />} />
      </Routes>
    </AppLocaleProvider>
  );
}

function MainApp() {
  usePromptSync();
  useCanvasSync();
  useTaskStatusSync();
  // 非持有窗口跟随：桌宠持有会话时对话页实时同步（interaction.state / interaction.frame）
  useInteractionLive();
  // 子智能体运行生命周期（agent_run.event）同步
  useAgentRunSync();
  // 演示 / 自动化预置：?onboarding=skip → 标记引导已完成；?lang=<语言码|auto> → 界面语言（只在挂载时处理一次）
  useEffect(() => {
    applyOnboardingUrlPreset();
    applyLocaleUrlPreset();
  }, []);
  return (
    <AppShell>
      <Suspense fallback={<Spin style={{ display: 'block', margin: '80px auto' }} />}>
        <Routes>
          <Route path="/" element={<StartPage />} />
          <Route path="/chat" element={<ChatPage />} />
          <Route path="/sessions/:id" element={<SessionReplayPage />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/tasks/:id" element={<TaskDetailPage />} />
          <Route path="/artifacts" element={<ArtifactsPage />} />
          <Route path="/canvases" element={<CanvasTemplatesPage />} />
          <Route path="/memory" element={<Scroll><MemoryPage /></Scroll>} />
          <Route path="/capabilities" element={<Scroll><ToolsPage /></Scroll>} />
          <Route path="/automation" element={<Scroll><RulesPage /></Scroll>} />
          {/* 设置是弹窗（AppShell 里挂着）：/settings?… 只负责解析深链、开弹窗、再回到弹窗下面的页面 */}
          <Route path="/settings" element={<SettingsDeepLink />} />
          {/* 观测页（原设置 › 诊断里的 8 页）：独立全宽路由 */}
          <Route path={`${DIAGNOSTICS_PATH}/:page`} element={<DiagnosticsPage />} />
          <Route path={DIAGNOSTICS_PATH} element={<Navigate to={diagnosticsPath(DEFAULT_DIAG_PAGE)} replace />} />
          {/* 安装后引导：全屏覆盖层（页面自己铺满视口，不改外壳） */}
          <Route path="/onboarding" element={<OnboardingPage />} />
          <Route path="/dev/:tab" element={<LegacyDevRedirect />} />
          {Object.entries(LEGACY_ROUTES).map(([from, to]) => (
            <Route key={from} path={from} element={<LegacyRedirect to={to} />} />
          ))}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
      {/* 会话舱：会话激活且不在对话页时右下角常驻（可拖动）；会话本体在 store，路由切换不断流 */}
      <SessionDock />
      {/* 画布放大弹窗（画布区行 / 对话流内联条目共用入口） */}
      <CanvasModal />
      {/* 新版本提示（仅桌面客户端；右下角常驻通知 → 设置弹窗 › 关于与更新） */}
      <UpdateNotice />
      {/* 安装包善后提示（仅桌面客户端）：更新装成功后新版本首次启动，问一次「下载」里的安装包删不删 */}
      <InstallerCleanupNotice />
      {/* 拍照快门（前台 take_photo）：倒计时数字 + 快门闪光；只有持有会话的窗口会触发，不挡操作 */}
      <PhotoShutterOverlay />
      {/* 摄像头打不开的指路（常驻通知）：权限被拒时给「打开摄像头权限设置」按钮，其余几类各说各的下一步 */}
      <CameraTroubleNotice />
      {/* 麦克风打不开的指路（常驻通知）：权限被拒时给「打开麦克风权限设置」按钮，其余几类各说各的下一步 */}
      <MicTroubleNotice />
    </AppShell>
  );
}
