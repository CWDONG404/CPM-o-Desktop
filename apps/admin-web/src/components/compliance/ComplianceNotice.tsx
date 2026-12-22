import { useNavigate } from 'react-router-dom';
import { RELEASE_PROFILE } from '../../release-profile';
import { BG_CONTAINER, BORDER_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';
import { AI_CONTENT_LABEL } from './contentLabel';

/**
 * 顶部常驻的 AI 生成提示。
 *
 * 承担境内发行合规义务的发行版（`compliance` 非 null）常驻显示，没有也不许有隐藏它的用户设置；
 * 不承担该义务的发行版整条不渲染——判断只读发行口径数据，外壳那边仍然无条件挂载本组件。
 */
export function AiContentNotice() {
  const navigate = useNavigate();
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
  return <div role="note" style={{ flex: 'none', padding: '5px 14px', background: BG_CONTAINER, borderBottom: `1px solid ${BORDER_SUBTLE}`, fontSize: 12, color: TEXT_SECONDARY }}>
    <strong style={{ color: 'var(--cpm-text-primary, inherit)' }}>{AI_CONTENT_LABEL}</strong> · {compliance.notice.body} <button type="button" onClick={() => void navigate('/settings?group=about')} style={{ border: 0, padding: 0, background: 'transparent', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>{compliance.notice.linkLabel}</button>
  </div>;
}

/** 备案底栏。备案编号属于发行方，逐条来自发行口径；不承担境内发行合规义务的发行版整条不渲染。 */
export function ComplianceFooter() {
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
  return <footer aria-label="OpenBMB 备案信息" style={{ flex: 'none', display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: '2px 12px', padding: '5px 10px', fontSize: 11, color: TEXT_SECONDARY, background: BG_CONTAINER, borderTop: `1px solid ${BORDER_SUBTLE}` }}>
    <span>OpenBMB</span>
    {compliance.filings.map(({ text, href }) => <a key={text} href={href} target="_blank" rel="noreferrer" style={{ color: 'inherit' }}>{text}</a>)}
  </footer>;
}
