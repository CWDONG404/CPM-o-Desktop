/**
 * 回放页时间轴卡：读数（「N 拍」带「拍」的释义）/ 形态切换（单行 / 五轨）/ 图例（单行 = 泳道色，think 泳道 = 后台在跑并附说明；
 * 五轨 = 画面 / 人声 / 工具事件 / 口播 / 幕后的色义）+ 全程时间轴 + 起止时刻。点格回调（页面据此定位对话流）。
 * 没有 unit 时整张卡只剩一行说明（「unit」带释义）。
 */
import { Segmented, Tooltip } from 'antd';
import { useMessages } from '../../i18n/messages';
import type { WorkspaceUnit } from '../../store/unitTracks';
import type { TimelineMode } from '../workspace/UnitTimeline';
import { BeatTerm, TrackLegend } from '../workspace/UnitTimelineParts';
import { ReplayTimeline } from './ReplayTimeline';
import { BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, LANE_COLORS, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';

const clock = (ts: number): string => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

/** 单行图例：泳道色（think 泳道附「这一拍前台在等后台」的说明）+「| 打断」。 */
function ReplayLaneLegend({ lanes, thinkHint, interrupt }: { lanes: Record<string, string>; thinkHint: string; interrupt: string }) {
  return (
    <>
      {Object.entries(lanes).map(([lane, label]) => {
        const legend = (
          <span key={lane} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <i style={{ width: 8, height: 8, borderRadius: 2, background: LANE_COLORS[lane], display: 'inline-block' }} />
            {label}
          </span>
        );
        return lane === 'think' ? (
          <Tooltip key={lane} title={thinkHint}>
            {legend}
          </Tooltip>
        ) : (
          legend
        );
      })}
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: STATUS_CRITICAL }}>| {interrupt}</span>
    </>
  );
}

export function ReplayTimelineCard({
  units,
  laneOnly,
  mode,
  onModeChange,
  cursorIndex,
  onPick,
  startTs,
  endTs,
}: {
  units: WorkspaceUnit[];
  /** 台账已清理、只剩 units 表的泳道（无五轨）。 */
  laneOnly: boolean;
  mode: TimelineMode;
  onModeChange(mode: TimelineMode): void;
  cursorIndex?: number;
  onPick(unit: WorkspaceUnit, index: number): void;
  startTs: number;
  endTs: number;
}) {
  const replay = useMessages().replay;
  const words = replay.timeline;
  const lanes = words.lanes as Record<string, string>;
  const readout = (unit: WorkspaceUnit, lane: string): string => `${words.readout(unit.unitIndex, lane, clock(unit.ts))}${unit.interrupted === true ? ` · ${words.interruptedMark}` : ''}`;
  if (units.length === 0) {
    // 没有 unit：整张卡收成一行（不再同时写「0 拍 · 每格一拍」、空图例和起止时刻——时段在页头摘要里）
    return (
      <div className="cpm-card cpm-replay-timeline-empty" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '10px 16px', flex: 'none', fontSize: 12, color: TEXT_SECONDARY }}>
        <BeatTerm>{words.empty}</BeatTerm>
      </div>
    );
  }
  return (
    <div className="cpm-card" style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '12px 16px 8px', flex: 'none' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8, fontSize: 11, color: TEXT_SECONDARY, flexWrap: 'wrap' }}>
        <span className="cpm-replay-timeline-summary" style={{ fontFamily: FONT_UTILITY, fontSize: 12, color: 'inherit' }}>
          <BeatTerm>{replay.summary.units(units.length)}</BeatTerm> · {words.cellHint}
        </span>
        <Segmented
          size="small"
          value={mode}
          onChange={(value) => onModeChange(value as TimelineMode)}
          options={[
            { value: 'single', label: words.single },
            { value: 'tracks', label: words.tracks },
          ]}
        />
        {laneOnly && <span>{words.laneOnly}</span>}
        <span style={{ flex: 1 }} />
        {mode === 'tracks' ? (
          // 五轨图例：AI 幕后轨的 think 色在回放页同样读作「后台在跑」
          <TrackLegend labels={{ think: lanes.think ?? '' }} hints={{ think: words.thinkLaneHint }} style={{ gap: 10 }} />
        ) : (
          <ReplayLaneLegend lanes={lanes} thinkHint={words.thinkLaneHint} interrupt={words.interrupt} />
        )}
      </div>
      <ReplayTimeline units={units} mode={mode} laneLabels={lanes} readout={readout} onPick={onPick} {...(cursorIndex !== undefined ? { cursorIndex } : {})} />
      <div style={{ display: 'flex', justifyContent: 'space-between', fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, marginTop: 2 }}>
        <span>{clock(startTs)}</span>
        <span>{clock(endTs)}</span>
      </div>
    </div>
  );
}
