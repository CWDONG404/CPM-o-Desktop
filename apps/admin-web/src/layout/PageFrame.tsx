/**
 * 普通页面框架（任务/成果/记忆/能力/自动化/设置/回放共用）：
 * 页头（文楷大标题 + 一句话说明 + 右侧动作）+ 可滚动内容区。对话页不用它。
 */
import type { ReactNode } from 'react';
import { Typography } from 'antd';
import { BORDER_SUBTLE, FONT_DISPLAY } from '../theme/tokens';
import { useDragRegionProps } from '../theme/appearance';

export interface PageFrameProps {
  title: ReactNode;
  /** 标题正下方、说明文字之前的一行（如可复制的 Trace ID）。 */
  titleExtra?: ReactNode;
  description?: ReactNode;
  /** 标题上方的面包屑/小字。 */
  crumb?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  /** 内容区不滚动（页面自己管布局高度，如回放页）。 */
  fixed?: boolean;
}

export function PageFrame({ title, titleExtra, description, crumb, actions, children, fixed = false }: PageFrameProps) {
  const dragRegion = useDragRegionProps();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="cpm-page-head" {...dragRegion} style={{ padding: '20px 32px 14px', display: 'flex', alignItems: 'flex-end', gap: 14, borderBottom: `1px solid ${BORDER_SUBTLE}`, flex: 'none', flexWrap: 'wrap' }}>
        <div style={{ minWidth: 0 }}>
          {crumb !== undefined && <div style={{ fontSize: 12, marginBottom: 6, display: 'flex', gap: 6, alignItems: 'center' }}>{crumb}</div>}
          <Typography.Title level={3} style={{ margin: 0, fontFamily: FONT_DISPLAY, fontSize: 24, lineHeight: 1.2, fontWeight: 600 }}>
            {title}
          </Typography.Title>
          {titleExtra}
          {description !== undefined && (
            <Typography.Text type="secondary" style={{ fontSize: 13, display: 'block', marginTop: 5 }}>
              {description}
            </Typography.Text>
          )}
        </div>
        <div style={{ flex: 1 }} />
        {actions !== undefined && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>{actions}</div>}
      </div>
      <div style={{ flex: 1, minHeight: 0, overflow: fixed ? 'hidden' : 'auto', padding: '16px 32px 20px', display: fixed ? 'flex' : undefined, flexDirection: fixed ? 'column' : undefined }}>
        {children}
      </div>
    </div>
  );
}
