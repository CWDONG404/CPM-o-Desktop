/**
 * 麦克风 VU 表（工作台「麦克风」卡 / 全局会话 Dock 共用——电平是数据不是装饰）。
 * 静音时电平由 store 归零（静音≠停止：仍按秒发静音帧）；条色沿用 LANE_COLORS.listen
 * （聆听语义，全站唯一色义）。Dock 常驻条用固定小宽度的微条形态。
 */
import { Typography } from 'antd';
import { useMessages } from '../i18n/messages';
import { BORDER_SUBTLE, LANE_COLORS, SURFACE_SUBTLE } from '../theme/tokens';

export interface VuMeterProps {
  /** 电平 0..1。 */
  level: number;
  /** 静音中（展示"时钟不停"说明；条形本身由 store 归零）。 */
  muted?: boolean;
  /** 条高（默认 8；Dock 微条给 6）。 */
  height?: number;
  /** 条宽（默认撑满容器；Dock 常驻条给固定小宽度）。 */
  width?: number | string;
  /** 静音说明文案；null 不显示（Dock 由「已静音」徽标兼任说明）。 */
  mutedCaption?: string | null;
}

export function VuMeter({
  level,
  muted = false,
  height = 8,
  width = '100%',
  mutedCaption,
}: VuMeterProps) {
  const common = useMessages().common;
  const caption = mutedCaption === undefined ? common.mutedCaption : mutedCaption;
  return (
    <div style={{ width }}>
      <div
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
        aria-label={common.micLevel}
        style={{
          height,
          borderRadius: height / 2,
          background: SURFACE_SUBTLE,
          border: `1px solid ${BORDER_SUBTLE}`,
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            width: `${Math.round(level * 100)}%`,
            height: '100%',
            background: LANE_COLORS.listen,
          }}
        />
      </div>
      {muted && caption !== null && (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {caption}
        </Typography.Text>
      )}
    </div>
  );
}
