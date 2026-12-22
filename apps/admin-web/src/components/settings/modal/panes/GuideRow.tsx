/**
 * 分组顶部的一行指引（「内容已迁出 → 去那里」；样式 settings-modal.css .cpm-settings-guide，沿用原任务组「去能力页」那一行）：
 * 图标 + 一句话 + 右侧链接。href 给站内地址（react-router Link：弹窗壳的 closesSettingsModal 先关设置弹窗再跳），
 * 或给 onClick（打开就绪中心这类不换页的动作）。行数宁少勿多：目前只有数据与隐私（→ 记忆页）、开发者（→ 就绪中心）各一行。
 */
import type { ReactNode } from 'react';
import { RightOutlined } from '@ant-design/icons';
import { Button } from 'antd';
import { Link } from 'react-router-dom';

export interface GuideRowProps {
  /** data-guide（单测 / 样式钩子）。 */
  guide: string;
  icon: ReactNode;
  text: string;
  linkLabel: string;
  href?: string;
  onClick?: () => void;
  /** 放在块（PaneBlock）里时加的间距类。 */
  inBlock?: boolean;
}

export function GuideRow({ guide, icon, text, linkLabel, href, onClick, inBlock = false }: GuideRowProps) {
  const label = (
    <>
      {linkLabel} <RightOutlined style={{ fontSize: 9 }} />
    </>
  );
  return (
    <div className={`cpm-settings-guide${inBlock ? ' cpm-settings-block-guide' : ''}`} role="note" data-guide={guide}>
      <span className="cpm-settings-guide-icon" aria-hidden>
        {icon}
      </span>
      <span className="cpm-settings-guide-text" title={text}>
        {text}
      </span>
      {href !== undefined ? (
        <Link to={href} data-href={href} className="cpm-settings-guide-link">
          {label}
        </Link>
      ) : (
        <Button type="link" size="small" className="cpm-settings-guide-link" onClick={onClick}>
          {label}
        </Button>
      )}
    </div>
  );
}
