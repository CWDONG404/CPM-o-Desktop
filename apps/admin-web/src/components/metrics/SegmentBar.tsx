/**
 * 委派全链路逐段拆分条（监控页签名元素）：横向表达时间，分段身份色染色，
 * 每段 tooltip 给出段名+时长；同一 kind 多段（多轮 LLM）依时间序并列。
 *
 * 色彩语义全站唯一（theme/tokens SEGMENT_COLORS），颜色跟实体不跟名次。
 */
import { Tooltip, Typography } from 'antd';
import type { DelegationSegment } from '../../types/api';
import { BORDER_SUBTLE, FONT_UTILITY, SEGMENT_COLORS, SEGMENT_LABELS, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

const BAR_HEIGHT = 18;
/** 堆叠段间 2px 底色缝（UI 规范 §6.4）。 */
const SEGMENT_GAP = 2;
/** 极小段的最低可视宽度（保证可点可看）。 */
const MIN_SEGMENT_PERCENT = 1.5;
/** 段内联毫秒标注的最低宽度占比——太窄放不下文字，退化为仅 tooltip。 */
const INLINE_LABEL_MIN_PERCENT = 9;

export interface SegmentBarProps {
  segments: DelegationSegment[];
  /** 换算比例分母（缺省=各段之和）。 */
  totalMs?: number;
}

function formatMs(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}s` : `${Math.round(value)}ms`;
}

export function SegmentBar({ segments, totalMs }: SegmentBarProps) {
  const sum = segments.reduce((acc, item) => acc + item.value, 0);
  const denominator = Math.max(totalMs ?? sum, sum, 1);
  return (
    <div
      style={{
        display: 'flex',
        gap: SEGMENT_GAP,
        height: BAR_HEIGHT,
        background: SURFACE_SUBTLE,
        border: `1px solid ${BORDER_SUBTLE}`,
        borderRadius: 4,
        overflow: 'hidden',
        padding: 1,
      }}
    >
      {segments.map((segment, index) => {
        const percent = Math.max((segment.value / denominator) * 100, MIN_SEGMENT_PERCENT);
        const label = SEGMENT_LABELS[segment.kind] ?? segment.kind;
        const round = typeof segment.payload?.round === 'number' ? `（第 ${segment.payload.round} 轮）` : '';
        return (
          <Tooltip key={index} title={`${label}${round}：${formatMs(segment.value)}`}>
            <div
              style={{
                width: `${percent}%`,
                background: SEGMENT_COLORS[segment.kind] ?? TEXT_SECONDARY,
                borderRadius: 2,
                cursor: 'default',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
              }}
            >
              {percent >= INLINE_LABEL_MIN_PERCENT ? (
                <span
                  style={{
                    fontSize: 10,
                    lineHeight: 1,
                    fontFamily: FONT_UTILITY,
                    color: '#fff',
                    textShadow: '0 0 2px rgba(0,0,0,0.45)',
                    whiteSpace: 'nowrap',
                    pointerEvents: 'none',
                  }}
                >
                  {formatMs(segment.value)}
                </span>
              ) : null}
            </div>
          </Tooltip>
        );
      })}
    </div>
  );
}

/** 段类别图例（≥2 系列必有图例——UI 规范 §6.5）。 */
export function SegmentLegend() {
  return (
    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
      {Object.entries(SEGMENT_LABELS).map(([kind, label]) => (
        <span key={kind} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span
            style={{
              width: 10,
              height: 10,
              borderRadius: 2,
              background: SEGMENT_COLORS[kind],
              display: 'inline-block',
            }}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12, fontFamily: FONT_UTILITY }}>
            {label}
          </Typography.Text>
        </span>
      ))}
    </div>
  );
}
