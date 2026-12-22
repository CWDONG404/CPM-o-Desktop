/**
 * unit 时间轴的共用件（语音栏 workspace/UnitTimeline 与回放页 replay/ReplayTimeline 共用同一套色义与文案）：
 * - TRACKS：五轨定义（渲染序 = 从人到 AI：画面 / 人声 / 工具事件 / 口播 / 幕后）；色 colorOf 与文案 textOf 分开，
 *   文案走 chat.unitTimeline（轨头、静息说明、来源 / 响度档）+ 泳道名（语音栏用 chat.voiceBar.lanes，回放页传自己的）；
 * - TOOL_EVENT_COLORS：input_event 轨脉冲色（握手 = 工具执行橙，回填 = 回填天蓝——同一语义同一色）；
 * - TrackLegend：五轨图例；LaneLegend：单行图例；
 * - BeatTerm：「拍 / unit」就地释义（虚线下划线，悬停 / 键盘聚焦出「1 拍 = 语音模型的一个处理单元（unit），约 1 秒」）。
 */
import type { CSSProperties, ReactNode } from 'react';
import { Tooltip } from 'antd';
import { useMessages, type Messages } from '../../i18n/messages';
import { audioTierOf, type WorkspaceUnit } from '../../store/unitTracks';
import { AUDIO_TIER_COLORS, LANE_COLORS, SEGMENT_COLORS, STATUS_CRITICAL, SURFACE_SUBTLE, TEXT_SECONDARY, TRACK_VIDEO_COLORS } from '../../theme/tokens';

/** input_event 脉冲色（沿用委派段色义：握手=工具执行橙，回填=回填天蓝）。 */
export const TOOL_EVENT_COLORS: Record<'tool_started' | 'tool_result', string> = {
  tool_started: SEGMENT_COLORS.delegation_tool_ms ?? '#e69f00',
  tool_result: SEGMENT_COLORS.delegation_backfill_ms ?? '#56b4e9',
};

export interface TimelineWords {
  t: Messages['chat']['unitTimeline'];
  /** 泳道名（键 = unit lane）。 */
  lanes: Readonly<Record<string, string>>;
  /** input_event 两类事件的名字（与图例同词）。 */
  toolEvents: Readonly<Record<'tool_started' | 'tool_result', string>>;
}

/** 语音栏口径的时间轴文案（回放页把 lanes 换成自己的泳道名）。 */
export function useTimelineWords(lanes?: Readonly<Record<string, string>>): TimelineWords {
  const chat = useMessages().chat;
  return {
    t: chat.unitTimeline,
    lanes: lanes ?? (chat.voiceBar.lanes as Record<string, string>),
    toolEvents: { tool_started: chat.voiceBar.legend.delegate, tool_result: chat.voiceBar.legend.backfill },
  };
}

export type TrackKey = keyof Messages['chat']['unitTimeline']['tracks'];

export interface TrackDef {
  key: TrackKey;
  /** 该拍在这一轨的色块（undefined = 静息：底色）。 */
  colorOf(unit: WorkspaceUnit): string | undefined;
  /** 悬停 / 读数里这一轨的事实文案。 */
  textOf(unit: WorkspaceUnit, words: TimelineWords): string;
  /** input_event 轨：画脉冲圆点，不画色块。 */
  pulse?: true;
}

const SPOKEN_LANES = new Set(['listen', 'speak', 'muted']);
const NON_SPOKEN_LANES = new Set(['think', 'tool_call']);
const laneName = (lane: string, words: TimelineWords): string => words.lanes[lane] ?? lane;

export const TRACKS: TrackDef[] = [
  {
    key: 'user_video',
    colorOf: (unit) => (unit.videoSource !== undefined ? TRACK_VIDEO_COLORS[unit.videoSource] : undefined),
    textOf: (unit, words) => (unit.videoSource === undefined ? words.t.rest.video : ((words.t.video as Record<string, string>)[unit.videoSource] ?? unit.videoSource)),
  },
  {
    key: 'user_audio',
    colorOf: (unit) => {
      const tier = audioTierOf(unit.rmsDb);
      return tier !== undefined ? AUDIO_TIER_COLORS[tier] : undefined;
    },
    textOf: (unit, words) => {
      const tier = audioTierOf(unit.rmsDb);
      return tier === undefined || unit.rmsDb === undefined ? words.t.rest.audio : words.t.loudness(words.t.audioTier[tier], unit.rmsDb);
    },
  },
  {
    key: 'input_event',
    pulse: true,
    colorOf: (unit) => {
      const first = unit.toolEvents?.[0];
      return first !== undefined ? TOOL_EVENT_COLORS[first.kind] : undefined;
    },
    textOf: (unit, words) => {
      const events = unit.toolEvents ?? [];
      return events.length === 0 ? words.t.rest.inputEvent : events.map((event) => words.t.toolEventLine(words.toolEvents[event.kind], event.label)).join(words.t.listSeparator);
    },
  },
  {
    key: 'ai_spoken',
    colorOf: (unit) => (SPOKEN_LANES.has(unit.lane) ? LANE_COLORS[unit.lane] : undefined),
    textOf: (unit, words) => (!SPOKEN_LANES.has(unit.lane) ? words.t.rest.spoken : unit.lane === 'listen' ? words.t.listenIdle : laneName(unit.lane, words)),
  },
  {
    key: 'ai_non_spoken',
    colorOf: (unit) => (NON_SPOKEN_LANES.has(unit.lane) ? LANE_COLORS[unit.lane] : undefined),
    textOf: (unit, words) => (!NON_SPOKEN_LANES.has(unit.lane) ? words.t.rest.nonSpoken : laneName(unit.lane, words)),
  },
];

/** 五轨清单（一拍一份）：`画面：摄像头` 这样一轨一行。 */
export function trackFacts(unit: WorkspaceUnit, words: TimelineWords): string[] {
  return TRACKS.map((track) => words.t.trackLine(words.t.tracks[track.key], track.textOf(unit, words)));
}

type LegendKey = keyof Messages['chat']['voiceBar']['legend'];

/** 五轨图例（色义与时间轴全站唯一；文字按 key 从 chat.voiceBar.legend 取）。 */
const TRACK_LEGEND: Array<{ key: LegendKey; color: string; round?: boolean }> = [
  { key: 'camera', color: TRACK_VIDEO_COLORS.camera ?? '' },
  { key: 'screen', color: TRACK_VIDEO_COLORS.screen ?? '' },
  { key: 'screenCamera', color: TRACK_VIDEO_COLORS.screen_camera ?? '' },
  { key: 'voiced', color: AUDIO_TIER_COLORS.voiced ?? '' },
  { key: 'soft', color: AUDIO_TIER_COLORS.soft ?? '' },
  { key: 'delegate', color: TOOL_EVENT_COLORS.tool_started, round: true },
  { key: 'backfill', color: TOOL_EVENT_COLORS.tool_result, round: true },
  { key: 'speak', color: LANE_COLORS.speak ?? '' },
  { key: 'think', color: LANE_COLORS.think ?? '' },
];

const legendRow: CSSProperties = { display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: TEXT_SECONDARY, alignItems: 'center' };

function Swatch({ color, round = false }: { color: string; round?: boolean }) {
  return <i style={{ width: 8, height: 8, borderRadius: round ? '50%' : 2, background: color, display: 'inline-block', flex: 'none' }} />;
}

/** 五轨图例 +「| 打断」；labels 可覆盖个别项（回放页 think = 后台在跑），hints 给个别项挂悬停说明。 */
export function TrackLegend({ labels = {}, hints = {}, style }: { labels?: Partial<Record<LegendKey, string>>; hints?: Partial<Record<LegendKey, string>>; style?: CSSProperties }) {
  const words = useMessages().chat.voiceBar;
  return (
    <div className="cpm-track-legend" style={{ ...legendRow, ...style }}>
      {TRACK_LEGEND.map((item) => {
        const entry = (
          <span key={item.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Swatch color={item.color} round={item.round ?? false} />
            {labels[item.key] ?? words.legend[item.key]}
          </span>
        );
        const hint = hints[item.key];
        return hint !== undefined ? (
          <Tooltip key={item.key} title={hint}>
            {entry}
          </Tooltip>
        ) : (
          entry
        );
      })}
      <span style={{ color: STATUS_CRITICAL }}>| {words.interrupt}</span>
    </div>
  );
}

/** 单行图例（泳道色 +「| 打断」）：语音栏单行模式的说明入口里用。 */
export function LaneLegend({ style }: { style?: CSSProperties }) {
  const words = useMessages().chat.voiceBar;
  return (
    <div className="cpm-lane-legend" style={{ ...legendRow, ...style }}>
      {Object.entries(words.lanes as Record<string, string>).map(([lane, label]) => (
        <span key={lane} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
          <Swatch color={LANE_COLORS[lane] ?? SURFACE_SUBTLE} />
          {label}
        </span>
      ))}
      <span style={{ color: STATUS_CRITICAL }}>| {words.interrupt}</span>
    </div>
  );
}

/** 「拍 / unit」就地释义：虚线下划线，悬停或键盘聚焦出释义；extra 接在释义下面（如图例）。 */
export function BeatTerm({ children, extra }: { children: ReactNode; extra?: ReactNode }) {
  const hint = useMessages().chat.unitTimeline.beatHint;
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      title={
        extra === undefined ? (
          hint
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <span>{hint}</span>
            {extra}
          </div>
        )
      }
    >
      <span className="cpm-beat-term" tabIndex={0} style={{ borderBottom: '1px dotted currentColor', cursor: 'help' }}>
        {children}
      </span>
    </Tooltip>
  );
}
