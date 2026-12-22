/**
 * 区块卡片共享组件（UI 规范 §7.3：发现两处长得像就抽象）。
 *
 * 全站所有内容区块统一走它：size=small 卡片 + 标题 + 右上角说明/动作，
 * 说明文案统一 12px secondary（此前各页手写 Typography.Text 的样式漂移在此归一）。
 */
import type { CSSProperties, ReactNode } from 'react';
import { Card, Typography } from 'antd';

export interface SectionCardProps {
  title?: ReactNode;
  /** 右上角一句话说明（12px secondary，与动作区可并存）。 */
  hint?: string;
  /** 右上角动作区（按钮等；在 hint 右侧）。 */
  actions?: ReactNode;
  style?: CSSProperties;
  bodyStyle?: CSSProperties;
  children: ReactNode;
}

export function SectionCard({ title, hint, actions, style, bodyStyle, children }: SectionCardProps) {
  const extra =
    hint !== undefined || actions !== undefined ? (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 12 }}>
        {hint !== undefined && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {hint}
          </Typography.Text>
        )}
        {actions}
      </span>
    ) : undefined;
  return (
    <Card size="small" title={title} extra={extra} style={style} styles={bodyStyle !== undefined ? { body: bodyStyle } : undefined}>
      {children}
    </Card>
  );
}
