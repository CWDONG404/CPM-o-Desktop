/**
 * 回放全程时间轴（历史会话）：全部 unit 按拍排开，单行 / 五轨同色义（色、五轨口径与轨头文案复用 workspace/UnitTimelineParts）。
 *
 * 大会话性能：同色相邻拍合并成一段（run-length）画成定位块，几千拍也只有几十上百个节点；
 * 不再给每一格挂 antd Tooltip（几千个浮层组件）——悬停读数统一显示在下方一行，点格回调定位对话。
 * 容器横向滚动（每拍最少 REPLAY_CELL_MIN_PX，不把几百拍挤成毛线）。
 */
import { useMemo, useState } from 'react';
import { Typography } from 'antd';
import type { WorkspaceUnit } from '../../store/unitTracks';
import type { TimelineMode } from '../workspace/UnitTimeline';
import { TOOL_EVENT_COLORS, TRACKS, trackFacts, useTimelineWords } from '../workspace/UnitTimelineParts';
import { BORDER_SUBTLE, FONT_UTILITY, LANE_COLORS, STATUS_CRITICAL_FILL, SURFACE_SUBTLE, TEXT_SECONDARY } from '../../theme/tokens';

/** 每拍最小宽（超出容器横向滚动）。 */
export const REPLAY_CELL_MIN_PX = 6;
const BLOCK_HEIGHT = 30;
const MARKER_HEIGHT = 5;
const TRACK_HEIGHT = 12;
const TRACK_GAP = 3;
const TRACK_HEAD_WIDTH = 64;

export interface TimelineRun {
  /** 段的色（undefined=静息）。 */
  color: string | undefined;
  start: number;
  length: number;
}

/** 相邻同色的拍合并成段（run-length）。 */
export function timelineRuns(units: readonly WorkspaceUnit[], colorOf: (unit: WorkspaceUnit) => string | undefined): TimelineRun[] {
  const runs: TimelineRun[] = [];
  units.forEach((unit, index) => {
    const color = colorOf(unit);
    const last = runs[runs.length - 1];
    if (last !== undefined && last.color === color) last.length += 1;
    else runs.push({ color, start: index, length: 1 });
  });
  return runs;
}

const pct = (value: number, total: number): string => `${(value / total) * 100}%`;

function Runs({ runs, total, height, radius = 2 }: { runs: TimelineRun[]; total: number; height: number; radius?: number }) {
  return (
    <div style={{ position: 'relative', height, background: SURFACE_SUBTLE, borderRadius: radius }}>
      {runs.map((run) =>
        run.color === undefined ? null : (
          <div key={run.start} style={{ position: 'absolute', top: 0, bottom: 0, left: pct(run.start, total), width: pct(run.length, total), background: run.color, borderRadius: radius }} />
        ),
      )}
    </div>
  );
}

/** 打断刻痕（与格对齐）。 */
function Interrupts({ units }: { units: readonly WorkspaceUnit[] }) {
  return (
    <div style={{ position: 'relative', height: MARKER_HEIGHT, marginBottom: 1 }}>
      {units.map((unit, index) =>
        unit.interrupted === true ? <div key={`i-${unit.unitIndex}-${index}`} style={{ position: 'absolute', top: 0, bottom: 0, left: pct(index, units.length), width: pct(1, units.length), minWidth: 2, background: STATUS_CRITICAL_FILL }} /> : null,
      )}
    </div>
  );
}

export function ReplayTimeline({
  units,
  mode,
  laneLabels,
  readout,
  onPick,
  cursorIndex,
}: {
  units: WorkspaceUnit[];
  mode: TimelineMode;
  /** 泳道名（回放页文案：think 泳道 = 后台在跑）。 */
  laneLabels: Readonly<Record<string, string>>;
  /** 悬停 / 定位读数一行（第几拍 · 泳道 · 时刻 …）。 */
  readout(unit: WorkspaceUnit, laneLabel: string): string;
  onPick?(unit: WorkspaceUnit, index: number): void;
  cursorIndex?: number;
}) {
  const [hover, setHover] = useState<number | null>(null);
  // 五轨轨头 / 逐轨事实走 chat.unitTimeline；AI 两轨的泳道名用回放页自己的（think = 后台在跑）
  const words = useTimelineWords(laneLabels);
  // 段与刻痕只随数据 / 形态变（悬停每动一下不重算）
  const laneRuns = useMemo(() => (mode === 'single' ? timelineRuns(units, (unit) => LANE_COLORS[unit.lane]) : []), [units, mode]);
  const trackRuns = useMemo(() => (mode === 'tracks' ? TRACKS.map((track) => (track.pulse === true ? [] : timelineRuns(units, (unit) => track.colorOf(unit)))) : []), [units, mode]);
  const total = units.length;
  if (total === 0) return null;
  const indexAt = (event: React.MouseEvent<HTMLDivElement>): number => {
    const rect = event.currentTarget.getBoundingClientRect();
    const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
    return Math.min(total - 1, Math.max(0, Math.floor(ratio * total)));
  };
  const shownIndex = hover ?? cursorIndex;
  const shown = shownIndex !== undefined ? units[shownIndex] : undefined;
  const facts = shown !== undefined && mode === 'tracks' ? trackFacts(shown, words).join(' · ') : '';

  return (
    <div>
      <div style={{ overflowX: 'auto', overflowY: 'hidden', paddingBottom: 4 }}>
        <div style={{ display: 'flex', minWidth: total * REPLAY_CELL_MIN_PX + (mode === 'tracks' ? TRACK_HEAD_WIDTH : 0) }}>
          {mode === 'tracks' && (
            <div style={{ width: TRACK_HEAD_WIDTH, flex: 'none', paddingTop: MARKER_HEIGHT + 1 }}>
              {TRACKS.map((track) => (
                <Typography.Text key={track.key} type="secondary" ellipsis style={{ display: 'block', fontSize: 11, lineHeight: `${TRACK_HEIGHT}px`, marginBottom: TRACK_GAP }}>
                  {words.t.tracks[track.key]}
                </Typography.Text>
              ))}
            </div>
          )}
          <div
            role="img"
            aria-label={shown !== undefined ? readout(shown, laneLabels[shown.lane] ?? shown.lane) : undefined}
            style={{ position: 'relative', flex: 1, minWidth: 0, cursor: onPick !== undefined ? 'pointer' : undefined }}
            onMouseMove={(event) => setHover(indexAt(event))}
            onMouseLeave={() => setHover(null)}
            onClick={(event) => {
              const index = indexAt(event);
              const unit = units[index];
              if (unit !== undefined) onPick?.(unit, index);
            }}
          >
            <Interrupts units={units} />
            {mode === 'single' ? (
              <Runs runs={laneRuns} total={total} height={BLOCK_HEIGHT} />
            ) : (
              TRACKS.map((track, trackIndex) => (
                <div key={track.key} style={{ marginBottom: TRACK_GAP }}>
                  {track.pulse === true ? (
                    <div style={{ position: 'relative', height: TRACK_HEIGHT, background: SURFACE_SUBTLE, borderRadius: 2 }}>
                      {units.map((unit, index) =>
                        (unit.toolEvents ?? []).length > 0 ? (
                          <span key={`e-${index}`} style={{ position: 'absolute', top: (TRACK_HEIGHT - 6) / 2, left: `calc(${pct(index + 0.5, total)} - 3px)`, width: 6, height: 6, borderRadius: '50%', background: TOOL_EVENT_COLORS[unit.toolEvents?.[0]?.kind ?? 'tool_started'] }} />
                        ) : null,
                      )}
                    </div>
                  ) : (
                    <Runs runs={trackRuns[trackIndex] ?? []} total={total} height={TRACK_HEIGHT} />
                  )}
                </div>
              ))
            )}
            {shownIndex !== undefined && (
              <div aria-hidden style={{ position: 'absolute', top: 0, bottom: 0, left: `calc(${pct(shownIndex + 0.5, total)} - 1px)`, width: 2, background: hover !== null ? BORDER_SUBTLE : STATUS_CRITICAL_FILL, pointerEvents: 'none' }} />
            )}
          </div>
        </div>
      </div>
      <div style={{ minHeight: 18, fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {shown !== undefined ? `${readout(shown, laneLabels[shown.lane] ?? shown.lane)}${facts !== '' ? ` · ${facts}` : ''}` : ' '}
      </div>
    </div>
  );
}
