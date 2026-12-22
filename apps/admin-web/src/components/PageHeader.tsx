/**
 * 页头共享组件（UI 规范 §7.3 复用纪律：全站页面标题层级统一，不再各页手写）。
 *
 * 结构即信息：标题（页面唯一任务的名字）+ 一句话说明（给谁看/看什么）+
 * 右侧动作区（页面级主操作，动词开头）。字号层级全站唯一，禁止页面自定标题字号。
 */
import type { ReactNode } from 'react';
import { Typography } from 'antd';
import { FONT_DISPLAY } from '../theme/tokens';

export interface PageHeaderProps {
  title: string;
  /** 一句话说明（本页看什么；可省略）。 */
  description?: string;
  /** 页面级动作区（主按钮/开关，动词开头）。 */
  extra?: ReactNode;
}

export function PageHeader({ title, description, extra }: PageHeaderProps) {
  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'space-between',
        gap: 16,
        marginBottom: 16,
        flexWrap: 'wrap',
      }}
    >
      <div style={{ minWidth: 0 }}>
        <Typography.Title level={4} style={{ margin: 0, fontSize: 18, lineHeight: '26px', fontFamily: FONT_DISPLAY }}>
          {title}
        </Typography.Title>
        {description !== undefined && (
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {description}
          </Typography.Text>
        )}
      </div>
      {extra !== undefined && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>{extra}</div>}
    </div>
  );
}
