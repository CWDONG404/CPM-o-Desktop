/**
 * 时间分隔线（活动流里相邻条目间隔 ≥ TIME_GAP_MS 时插一条；流首「上一会话 · 起止」也用它）：
 * 居中细线 + 等宽小字时刻，跨日带日期标签（今天 / 昨天 / M-DD）。role=separator + aria-label 让读屏也读得到；
 * 时刻格式随当前语言（formatClock）。
 */
import { formatClock, sessionDayLabel } from '../../api/sessions';
import { BORDER_SUBTLE, FONT_UTILITY, TEXT_SECONDARY } from '../../theme/tokens';

export function TimeGapLine({ ts, dayChanged = false, label }: { ts: number; dayChanged?: boolean; label?: string }) {
  const text = label ?? `${dayChanged ? `${sessionDayLabel(ts)} ` : ''}${formatClock(ts)}`;
  return (
    <div className="cpm-timegap" role="separator" aria-label={text} style={{ display: 'flex', alignItems: 'center', gap: 10, margin: '10px 0 12px', color: TEXT_SECONDARY, fontSize: 11 }}>
      <span aria-hidden style={{ flex: 1, height: 1, background: BORDER_SUBTLE }} />
      <time dateTime={Number.isFinite(ts) ? new Date(ts).toISOString() : undefined} style={{ fontFamily: FONT_UTILITY, flex: 'none' }}>
        {text}
      </time>
      <span aria-hidden style={{ flex: 1, height: 1, background: BORDER_SUBTLE }} />
    </div>
  );
}
