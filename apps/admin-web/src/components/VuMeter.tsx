/**
 * 麦克风 VU 表（工作台「麦克风」卡 / 全局会话 Dock 共用——电平是数据不是装饰）。
 * 静音时电平由 store 归零（静音≠停止：仍按秒发静音帧）；条色沿用 LANE_COLORS.listen
 * （聆听语义，全站唯一色义）。Dock 常驻条用固定小宽度的微条形态。
 * 常驻条（语音栏 / 会话舱）开 restMarks：槽里垫几道浅色短竖条当「静止刻度」，电平为 0 时也读得出这是一枚电平表
 * （不再是一块空灰胶囊、像坏掉的控件）；有电平时填充条从左盖过刻度，显示与原来一致。
 */
import { Typography } from 'antd';
import { useMessages } from '../i18n/messages';
import { BORDER_SUBTLE, LANE_COLORS, SURFACE_SUBTLE, TEXT_TERTIARY } from '../theme/tokens';

/** 静止刻度的道数（微条宽 40–44px 时 5 道最匀）。 */
export const VU_REST_MARKS = 5;

export interface VuMeterProps {
  /** 电平 0..1。 */
  level: number;
  /** 静音中（展示"时钟不停"说明；条形本身由 store 归零）。 */
  muted?: boolean;
  /** 条高（默认 8；Dock 微条给 6）。 */
  height?: number;
  /** 条宽（默认撑满容器；Dock 常驻条给固定小宽度）。 */
  width?: number | string;
  /** 静音说明文案；不传用默认说明（audio.input.meterMuted），null 不显示（Dock 由「已静音」徽标兼任说明）。 */
  mutedCaption?: string | null;
  /** 槽里垫静止刻度（常驻条形态用；细条形态不开）。 */
  restMarks?: boolean;
}

export function VuMeter({ level, muted = false, height = 8, width = '100%', mutedCaption, restMarks = false }: VuMeterProps) {
  const words = useMessages().audio.input;
  const caption = mutedCaption === undefined ? words.meterMuted : mutedCaption;
  const markHeight = Math.max(3, Math.round(height * 0.3));
  return (
    <div style={{ width }}>
      <div
        role="meter"
        className={restMarks ? 'cpm-vu has-rest-marks' : 'cpm-vu'}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(level * 100)}
        aria-label={words.meterLabel}
        style={{
          position: 'relative',
          height,
          borderRadius: height / 2,
          background: SURFACE_SUBTLE,
          border: `1px solid ${BORDER_SUBTLE}`,
          overflow: 'hidden',
        }}
      >
        {restMarks && (
          <span
            aria-hidden
            className="cpm-vu-rest"
            style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'space-evenly', padding: `0 ${Math.round(height / 3)}px` }}
          >
            {Array.from({ length: VU_REST_MARKS }, (_, i) => (
              <i key={i} style={{ display: 'block', width: 2, height: markHeight, borderRadius: 1, background: TEXT_TERTIARY, opacity: 0.4 }} />
            ))}
          </span>
        )}
        <div
          style={{
            position: 'relative',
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
