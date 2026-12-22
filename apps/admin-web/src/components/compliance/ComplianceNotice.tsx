import { RELEASE_PROFILE } from '../../release-profile';
import { AI_CONTENT_LABEL } from './contentLabel';
/**
 * 顶部常驻的 AI 生成提示。
 *
 * 承担境内发行合规义务的发行版（`compliance` 非 null）常驻显示，没有也不许有隐藏它的用户设置；
 * 不承担该义务的发行版整条不渲染——判断只读发行口径数据，外壳那边仍然无条件挂载本组件。
 */
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
    <strong style={{ color: 'var(--cpm-text-primary, inherit)' }}>{AI_CONTENT_LABEL}</strong> · {compliance.notice.body} <button type="button" onClick={() => void navigate('/settings?group=about')} style={{ border: 0, padding: 0, background: 'transparent', color: 'inherit', textDecoration: 'underline', cursor: 'pointer' }}>{compliance.notice.linkLabel}</button>
/** 备案底栏。备案编号属于发行方，逐条来自发行口径；不承担境内发行合规义务的发行版整条不渲染。 */
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
    {compliance.filings.map(({ text, href }) => <a key={text} href={href} target="_blank" rel="noreferrer" style={{ color: 'inherit' }}>{text}</a>)}
