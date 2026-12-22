/**
 * 观测页 › 接口文档（设置 › 开发者 › 观测页的一行）：管理面 /docs.md 就地渲染 + 对外 Brain API 文档入口（免鉴权自述路由）。
 * 文档正文是服务端 Markdown 原文；卡片自己的标题 / 按钮 / 空态走文案包 settings.apiDocs。
 */
import { Button, Typography } from 'antd';
import { useQuery } from '@tanstack/react-query';
import { apiGetText } from '../../api/http';
import { MarkdownText } from '../MarkdownText';
import { useMessages } from '../../i18n/messages';
import { BG_CONTAINER, BORDER_SUBTLE } from '../../theme/tokens';

export function ApiDocsPanel() {
  const m = useMessages();
  const docs = useQuery({ queryKey: ['docs', 'admin-api'], queryFn: () => apiGetText('/docs.md'), staleTime: 300_000, retry: false });
  return (
    <div className="cpm-settings-api-docs" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '14px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{m.settings.apiDocs.title}</div>
          <span style={{ flex: 1 }} />
          <Button size="small" onClick={() => window.open('/api/v1/docs', '_blank')}>
            {m.settings.apiDocs.adminApi}
          </Button>
          <Button size="small" onClick={() => window.open('/api/v1/brain/docs', '_blank')}>
            {m.settings.apiDocs.brainApi}
          </Button>
        </div>
        <div style={{ borderTop: `1px solid ${BORDER_SUBTLE}`, paddingTop: 10, maxHeight: '62vh', overflowY: 'auto' }}>
          {docs.isLoading ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{m.common.loading}</Typography.Text>
          ) : docs.data !== undefined ? (
            <MarkdownText text={docs.data} style={{ fontSize: 12.5 }} />
          ) : (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>{m.settings.apiDocs.notAvailable}</Typography.Text>
          )}
        </div>
      </div>
    </div>
  );
}
