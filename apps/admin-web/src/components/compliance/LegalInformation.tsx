import { useState } from 'react';
import { Button, Modal, Space } from 'antd';
import { MarkdownText } from '../MarkdownText';
import { ContentLabellingTool } from './ContentLabellingTool';
import { ComplianceFooter } from './ComplianceNotice';
import { RELEASE_PROFILE } from '../../release-profile';
import { BG_CONTAINER, BORDER_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

/**
 * 关于页的「法律与合规」区（模型责任提示 + 使用条款 / 隐私说明 + AI 标识工具 + 备案底栏）。
 *
 * 全部文本属于发行方，住在发行口径里；不承担境内发行合规义务的发行版整张卡不渲染
 * （AboutPanel 那边仍然无条件挂载本组件，由这里自己短路）。
 */
export function LegalInformation() {
  const [document, setDocument] = useState<'terms' | 'privacy' | null>(null);
  const compliance = RELEASE_PROFILE.compliance;
  if (compliance === null) return null;
  return <section aria-label="法律与合规" className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
    <h3 style={{ fontSize: 13, margin: '0 0 10px' }}>法律与合规</h3>
    <p style={{ fontSize: 13, margin: '0 0 10px' }}>{compliance.modelServiceNotice}</p>
    <p style={{ color: TEXT_SECONDARY, fontSize: 12, margin: '0 0 10px' }}>AI 生成内容可能不准确，请核实后使用。导出会话及 AI 语音时自动保留来源标识，请勿删除、篡改或隐匿。</p>
    <Space wrap>
      <Button onClick={() => setDocument('terms')}>使用条款</Button>
      <Button onClick={() => setDocument('privacy')}>隐私说明</Button>
      <ContentLabellingTool />
    </Space>
    <div style={{ marginTop: 12 }}><ComplianceFooter /></div>
    <Modal title={document === 'terms' ? '使用条款' : '隐私说明'} open={document !== null} onCancel={() => setDocument(null)} footer={<Button onClick={() => setDocument(null)}>关闭</Button>} width={760} styles={{ body: { maxHeight: '65vh', overflowY: 'auto' } }}>
      <MarkdownText text={document === 'terms' ? compliance.termsOfUse : compliance.privacyNotice} />
    </Modal>
  </section>;
}
