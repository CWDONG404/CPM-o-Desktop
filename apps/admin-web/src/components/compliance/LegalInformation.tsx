import { RELEASE_PROFILE } from '../../release-profile';
/**
 * 关于页的「法律与合规」区（模型责任提示 + 使用条款 / 隐私说明 + AI 标识工具 + 备案底栏）。
 *
 * 全部文本属于发行方，住在发行口径里；不承担境内发行合规义务的发行版整张卡不渲染
 * （AboutPanel 那边仍然无条件挂载本组件，由这里自己短路）。
 */
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
    <p style={{ fontSize: 13, margin: '0 0 10px' }}>{compliance.modelServiceNotice}</p>
      <MarkdownText text={document === 'terms' ? compliance.termsOfUse : compliance.privacyNotice} />
