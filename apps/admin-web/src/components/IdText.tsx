/**
 * ID 类字段统一展示：mono 字体 + 悬停可点击复制（复制的是完整 ID，展示可截断）。
 * 会话/任务/运行/委派 ID 各表共用，别再各自手写 span。
 */
import { Typography } from 'antd';
import { FONT_UTILITY } from '../theme/tokens';

export interface IdTextProps {
  /** 完整 ID（复制内容）。 */
  value: string;
  /** 展示前 N 位（缺省全量展示）。 */
  head?: number;
}

export function IdText({ value, head }: IdTextProps) {
  const shown = head !== undefined && value.length > head ? `${value.slice(0, head)}…` : value;
  return (
    <Typography.Text
      style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}
      copyable={{ text: value, tooltips: [`复制 ${value}`, '已复制'] }}
    >
      {shown}
    </Typography.Text>
  );
}
