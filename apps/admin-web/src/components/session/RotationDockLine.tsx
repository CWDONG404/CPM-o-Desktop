/**
 * 会话舱里的「记忆延续」一行（SessionDock：DockVideoLine 与 MiniTicks 之间）：
 * - 后台正在整理记忆 / 记忆已就绪等停顿 → 一行次要色轻提示（不弹窗、不遮罩：对话照常，用户只需知道在整理）；
 *   用户中途启用视频引起的切换（trigger=media）说「准备切换到视频会话」，不说「接到新连接」；
 * - 设置 rotation.showUsageMeter 打开时 → 小用量环 + 「上下文已用 N%」（ratio 来自最近一帧，idle 帧也带；
 *   ≥ 触发阈值附近换告警色——数据不是装饰，色义沿用全站状态色）。
 * 两者都没有时整行不渲染，舱高度不变。文案全部走 i18n（rotation 域）。
 */
import { Progress, Tooltip } from 'antd';
import { useConfig } from '../../hooks/useConfig';
import { useMessages } from '../../i18n/messages';
import { useInteractionSessionStore } from '../../store/interactionSession';
import { rotationIsMediaSwitch, rotationPercent, rotationShowsHint } from '../../store/rotation';
import { ACCENT, STATUS_CRITICAL, STATUS_WARNING, TEXT_SECONDARY } from '../../theme/tokens';

/** 用量环直径（与舱里的心跳灯 / 录音点同一量级）。 */
const METER_SIZE = 16;
/** 用量环换色点：接近触发阈值（默认 0.8）前先黄、到强制阈值（默认 0.92）附近转红。 */
const METER_WARN_RATIO = 0.7;
const METER_CRITICAL_RATIO = 0.9;

function meterColor(ratio: number): string {
  if (ratio >= METER_CRITICAL_RATIO) return STATUS_CRITICAL;
  if (ratio >= METER_WARN_RATIO) return STATUS_WARNING;
  return ACCENT;
}

export function RotationDockLine() {
  const words = useMessages().rotation.dock;
  const rotation = useInteractionSessionStore((state) => state.rotation);
  const { data } = useConfig('rotation');
  const showMeter = data?.fields.find((field) => field.key === 'showUsageMeter')?.value === true;
  const hint = rotationShowsHint(rotation);
  if (rotation === null || (!hint && !showMeter)) return null;
  const percent = rotationPercent(rotation.ratio);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, color: TEXT_SECONDARY, minWidth: 0 }}>
      {showMeter && (
        <Tooltip title={words.usageHint}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: 'none' }}>
            <Progress type="circle" size={METER_SIZE} percent={Math.min(100, percent)} showInfo={false} strokeColor={meterColor(rotation.ratio)} strokeWidth={14} aria-label={words.usage(percent)} />
            <span style={{ fontVariantNumeric: 'tabular-nums' }}>{words.usage(percent)}</span>
          </span>
        </Tooltip>
      )}
      {hint && (
        <span role="status" style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {rotationIsMediaSwitch(rotation)
            ? rotation.phase === 'ready'
              ? words.readyForVideo
              : words.compressingForVideo
            : rotation.phase === 'ready'
              ? words.ready
              : words.compressing}
        </span>
      )}
    </div>
  );
}
