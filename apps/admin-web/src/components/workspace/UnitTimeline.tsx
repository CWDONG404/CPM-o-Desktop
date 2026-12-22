/**
 * unit 时间轴（交互工作台的签名元素，UI 规范 §一.3 / §6.7）：对话页底部语音栏里的脉搏条（单行）与五轨。
 *
 * 每秒一拍、一拍一格：最近 60 个 unit 从左向右滚动，无动画（时钟本身就是节奏；
 * 顺带天然满足 prefers-reduced-motion）。打断点在格顶打红色刻痕。
 *
 * 两种形态（语音栏小箭头切换）：
 * - 单行：lane 色块流（聆听 / 说话 / 工具调用 / 思考 / 静音——色义全站唯一）；悬停一格看「第 N 拍 · 泳道 · 时刻 · 命中」；
 * - 五轨：MiniCPM-o 5.5 unit 真实结构逐轨展开（轨头短标签 + 同一时间列对齐）：画面 · 人声 · 工具事件 · AI 口播 · AI 幕后；
 *   悬停任一格看整列五轨清单。
 * 五轨定义、色义与图例在 UnitTimelineParts（回放页全程时间轴共用）；文案全部走 chat.unitTimeline / chat.voiceBar。
 */
import { Tooltip, Typography } from 'antd';
import { UNITS_WINDOW } from '../../hooks/useInteractionSession';
import { intlTag, useLocale } from '../../i18n/locale';
import type { WorkspaceUnit } from '../../store/unitTracks';
import { BORDER_SUBTLE, FONT_UTILITY, LANE_COLORS, STATUS_CRITICAL_FILL, SURFACE_SUBTLE } from '../../theme/tokens';
import { TOOL_EVENT_COLORS, TRACKS, trackFacts, useTimelineWords, type TimelineWords } from './UnitTimelineParts';

const BLOCK_HEIGHT = 32;
const MARKER_HEIGHT = 6;
/** 五轨模式：单轨行高（五轨总高≈单行块高的两倍出头，仍然安静）。 */
const TRACK_HEIGHT = 14;
const TRACK_GAP = 3;
/** 轨头短标签列宽。 */
const TRACK_HEAD_WIDTH = 64;

export type TimelineMode = 'single' | 'tracks';

const clockOf = (ts: number, tag: string): string => new Date(ts).toLocaleTimeString(tag, { hour12: false });

/** 单行模式逐格悬停：第 N 拍 · 泳道 · 时刻 · 命中 / 空拍（· 打断点）。 */
export function beatHover(unit: WorkspaceUnit, words: TimelineWords, tag: string): string {
  const lane = words.lanes[unit.lane] ?? unit.lane;
  const detail = unit.lane === 'listen' ? words.t.listenIdle : words.t.hit(lane);
  return [words.t.cell(unit.unitIndex, lane, clockOf(unit.ts, tag)), detail, ...(unit.interrupted === true ? [words.t.interruptedMark] : [])].join(' · ');
}

/** 五轨模式悬停：该列（同一拍）五轨清单。 */
function unitTracksTooltip(unit: WorkspaceUnit, words: TimelineWords, tag: string) {
  return (
    <div style={{ fontSize: 12, lineHeight: 1.7 }}>
      <div style={{ fontFamily: FONT_UTILITY }}>
        {words.t.column(unit.unitIndex, clockOf(unit.ts, tag))}
        {unit.interrupted === true ? ` · ${words.t.interruptedMark}` : ''}
      </div>
      {trackFacts(unit, words).map((line, index) => (
        <div key={TRACKS[index]?.key ?? index}>{line}</div>
      ))}
    </div>
  );
}

/** 固定 60 槽：右对齐填充，左侧空槽表示"还没走到的历史"。 */
function toSlots(units: WorkspaceUnit[]): Array<WorkspaceUnit | null> {
  return [...Array.from({ length: Math.max(0, UNITS_WINDOW - units.length) }, () => null), ...units.slice(-UNITS_WINDOW)];
}

/** 五轨里还没走到的空槽。 */
const EMPTY_TRACK_CELL: React.CSSProperties = { flex: 1, minWidth: 0, height: TRACK_HEIGHT, borderRadius: 2, background: SURFACE_SUBTLE, border: `1px dashed ${BORDER_SUBTLE}` };

// ─── 单行模式 ────────────────────────────────────────────────

export function SingleLane({ slots }: { slots: Array<WorkspaceUnit | null> }) {
  const words = useTimelineWords();
  const tag = intlTag(useLocale());
  return (
    <div role="img" aria-label={words.t.singleAria(UNITS_WINDOW)} style={{ display: 'flex', gap: 2, alignItems: 'flex-end' }}>
      {slots.map((unit, index) => {
        const key = unit !== null ? `u-${unit.unitIndex}` : `empty-${index}`;
        const cell = (
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ height: MARKER_HEIGHT }}>{unit?.interrupted === true && <div style={{ height: MARKER_HEIGHT, background: STATUS_CRITICAL_FILL }} />}</div>
            <div
              style={{
                height: BLOCK_HEIGHT,
                borderRadius: 2,
                background: unit !== null ? (LANE_COLORS[unit.lane] ?? SURFACE_SUBTLE) : SURFACE_SUBTLE,
                border: unit !== null ? 'none' : `1px dashed ${BORDER_SUBTLE}`,
              }}
            />
          </div>
        );
        return unit !== null ? (
          <Tooltip key={key} title={beatHover(unit, words, tag)} mouseEnterDelay={0}>
            {cell}
          </Tooltip>
        ) : (
          <div key={key} style={{ flex: 1, minWidth: 0, display: 'flex' }}>
            {cell}
          </div>
        );
      })}
    </div>
  );
}

// ─── 五轨模式 ────────────────────────────────────────────────

export function TrackLanes({ slots }: { slots: Array<WorkspaceUnit | null> }) {
  const words = useTimelineWords();
  const tag = intlTag(useLocale());
  return (
    <div role="img" aria-label={words.t.tracksAria(UNITS_WINDOW)}>
      {/* 打断刻痕行（与列对齐，轨头列留白） */}
      <div style={{ display: 'flex', gap: 2, marginBottom: 1 }}>
        <div style={{ width: TRACK_HEAD_WIDTH, flex: 'none' }} />
        {slots.map((unit, index) => (
          <div key={unit !== null ? `m-${unit.unitIndex}` : `me-${index}`} style={{ flex: 1, minWidth: 0, height: MARKER_HEIGHT }}>
            {unit?.interrupted === true && <div style={{ height: MARKER_HEIGHT, background: STATUS_CRITICAL_FILL }} />}
          </div>
        ))}
      </div>
      {TRACKS.map((track) => (
        <div key={track.key} style={{ display: 'flex', gap: 2, alignItems: 'center', marginBottom: TRACK_GAP }}>
          <Typography.Text type="secondary" ellipsis style={{ width: TRACK_HEAD_WIDTH, flex: 'none', fontSize: 11, lineHeight: `${TRACK_HEIGHT}px` }}>
            {words.t.tracks[track.key]}
          </Typography.Text>
          {slots.map((unit, index) => {
            const key = unit !== null ? `${track.key}-${unit.unitIndex}` : `${track.key}-empty-${index}`;
            if (unit === null) return <div key={key} style={EMPTY_TRACK_CELL} />;
            const events = track.pulse === true ? (unit.toolEvents ?? []) : [];
            return (
              <Tooltip key={key} title={unitTracksTooltip(unit, words, tag)} mouseEnterDelay={0}>
                {track.pulse === true ? (
                  // input_event 轨：静息底 + 脉冲圆点标记（tool_started 橙 / tool_result 天蓝）
                  <div style={{ flex: 1, minWidth: 0, height: TRACK_HEIGHT, borderRadius: 2, background: SURFACE_SUBTLE, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1 }}>
                    {events.slice(0, 2).map((event, eventIndex) => (
                      <span key={`${event.kind}-${eventIndex}`} style={{ width: 6, height: 6, borderRadius: '50%', background: TOOL_EVENT_COLORS[event.kind], display: 'inline-block' }} />
                    ))}
                  </div>
                ) : (
                  <div style={{ flex: 1, minWidth: 0, height: TRACK_HEIGHT, borderRadius: 2, background: track.colorOf(unit) ?? SURFACE_SUBTLE }} />
                )}
              </Tooltip>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export interface UnitTimelineProps {
  units: WorkspaceUnit[];
  /** 形态（语音栏用小箭头切换：收起 = 单行脉搏条，展开 = 五轨）。 */
  mode: TimelineMode;
}

export function UnitTimeline({ units, mode }: UnitTimelineProps) {
  const slots = toSlots(units);
  return mode === 'single' ? <SingleLane slots={slots} /> : <TrackLanes slots={slots} />;
}
