/**
 * 独立观测页 /diagnostics/:page（原设置 › 诊断分组里渲染的观测页，现在是全宽页面；设置弹窗的诊断组只放链接）：
 * PageFrame 标题 = 文案包 diagPages[page].label、说明 = description，顶部一行「← 设置 › 开发者」把设置弹窗开回开发者组（分组 key 仍是 diagnostics）；
 * 内容复用 DiagnosticsView（pages/dev/* lazy 装载；它们自带的中文 PageHeader 标题由 settings-modal.css 隐藏，动作区保留）。
 * 非法 page 回 /diagnostics/topology（query 保留）。
 */
import { LeftOutlined } from '@ant-design/icons';
import { Navigate, useLocation, useParams } from 'react-router-dom';
import { DiagnosticsView } from '../components/settings/DiagnosticsView';
import { DEFAULT_DIAG_PAGE, DIAG_PAGES, diagnosticsPath, isDiagPageKey, settingsSectionHref } from '../components/settings/settingsSections';
import { useMessages } from '../i18n/messages';
import { PageFrame } from '../layout/PageFrame';
import { openSettings } from '../store/settingsModal';

export default function DiagnosticsPage() {
  const { page } = useParams();
  const location = useLocation();
  const m = useMessages();
  if (!isDiagPageKey(page)) return <Navigate to={diagnosticsPath(DEFAULT_DIAG_PAGE, location.search)} replace />;
  const text = m.settings.diagPages[DIAG_PAGES[page].text];
  const back = (): void => openSettings(settingsSectionHref('diagnostics'));
  return (
    <PageFrame
      crumb={
        <a
          role="button"
          tabIndex={0}
          className="cpm-diagnostics-back"
          onClick={back}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              back();
            }
          }}
        >
          <LeftOutlined style={{ fontSize: 11 }} />
          {m.settings.page.title} › {m.settings.sections.diagnostics.label}
        </a>
      }
      title={text.label}
      description={text.description}
    >
      <div className="cpm-diagnostics-page" data-page={page}>
        <DiagnosticsView page={page} />
      </div>
    </PageFrame>
  );
}
