/**
 * unit 时间轴文案走 i18n（01-05 / 01-07）：
 * - 五轨轨头、静息说明、来源 / 响度档、工具事件全部来自 chat.unitTimeline（换英文后不再出现写死的中文）；
 * - 单行逐格悬停是「第 N 拍 · 泳道 · 时刻 · 命中」，不再是 `unit #N`；
 * - 回放页时间轴卡：「N 拍」带「拍」的释义；五轨形态出五轨图例（think 读作「后台在跑」），单行形态出泳道图例。
 * 本仓前端测试没有 DOM：静态渲染看标记，悬停文案直接调文案函数。
 */
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= { matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }), addEventListener: noop, removeEventListener: noop, location: { protocol: 'http:', host: '127.0.0.1', search: '' } };
});

import { UnitTimeline, beatHover } from '../src/components/workspace/UnitTimeline';
import { TRACKS, trackFacts, type TimelineWords } from '../src/components/workspace/UnitTimelineParts';
import { ReplayTimelineCard } from '../src/components/replay/ReplayTimelineCard';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { WorkspaceUnit } from '../src/store/unitTracks';
import { seedStore } from './helpers/ssrStore';

const T0 = Date.UTC(2026, 9, 1, 2, 0, 0);
const UNITS: WorkspaceUnit[] = [
  { type: 'unit.tick', unitIndex: 11, lane: 'listen', ts: T0 },
  { type: 'unit.tick', unitIndex: 12, lane: 'speak', ts: T0 + 1_000, videoSource: 'camera', rmsDb: -20, interrupted: true },
  { type: 'unit.tick', unitIndex: 13, lane: 'think', ts: T0 + 2_000, toolEvents: [{ kind: 'tool_started', delegationId: 'd1', label: '查周三日程' }] },
];

function wordsOf(locale: 'zh-CN' | 'en'): TimelineWords {
  const chat = getMessages(locale).chat;
  return { t: chat.unitTimeline, lanes: chat.voiceBar.lanes as Record<string, string>, toolEvents: { tool_started: chat.voiceBar.legend.delegate, tool_result: chat.voiceBar.legend.backfill } };
}

afterEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

describe('unit 时间轴文案', () => {
  it('五轨轨头随语言切换：英文界面不再出现写死的中文轨头', () => {
    seedStore(useLocaleStore, { preference: 'en', locale: 'en' });
    const en = getMessages('en').chat.unitTimeline;
    const html = renderToStaticMarkup(<UnitTimeline units={UNITS} mode="tracks" />);
    for (const track of TRACKS) expect(html).toContain(`>${en.tracks[track.key]}<`);
    for (const zh of Object.values(getMessages('zh-CN').chat.unitTimeline.tracks)) expect(html).not.toContain(`>${zh}<`);
    expect(html).toContain(`aria-label="${en.tracksAria(60)}"`);
  });

  it('单行逐格悬停：「第 N 拍 · 泳道 · 时刻 · 命中」+ 打断点；空拍写 listen（空拍）；不再是 unit #N', () => {
    const words = wordsOf('zh-CN');
    const speak = beatHover(UNITS[1]!, words, 'zh-CN');
    expect(speak.startsWith(words.t.cell(12, words.lanes.speak!, ''))).toBe(true);
    expect(speak).toContain(words.t.hit(words.lanes.speak!));
    expect(speak.endsWith(words.t.interruptedMark)).toBe(true);
    expect(beatHover(UNITS[0]!, words, 'zh-CN')).toContain(words.t.listenIdle);
    expect(speak).not.toContain('unit #');
    expect(beatHover(UNITS[1]!, wordsOf('en'), 'en')).toMatch(/^Beat 12 · Speaking · /);
  });

  it('五轨清单：每轨一行，来源 / 响度 / 工具事件用文案包的词（工具事件与图例同词）', () => {
    const words = wordsOf('zh-CN');
    const facts = trackFacts(UNITS[1]!, words);
    expect(facts).toEqual([
      words.t.trackLine(words.t.tracks.user_video, words.t.video.camera),
      words.t.trackLine(words.t.tracks.user_audio, words.t.loudness(words.t.audioTier.voiced, -20)),
      words.t.trackLine(words.t.tracks.input_event, words.t.rest.inputEvent),
      words.t.trackLine(words.t.tracks.ai_spoken, words.lanes.speak!),
      words.t.trackLine(words.t.tracks.ai_non_spoken, words.t.rest.nonSpoken),
    ]);
    expect(trackFacts(UNITS[2]!, words)[2]).toBe(words.t.trackLine(words.t.tracks.input_event, words.t.toolEventLine(words.toolEvents.tool_started, '查周三日程')));
  });
});

describe('回放页时间轴卡', () => {
  const zh = getMessages('zh-CN');
  const render = (mode: 'single' | 'tracks'): string =>
    renderToStaticMarkup(<ReplayTimelineCard units={UNITS} laneOnly={false} mode={mode} onModeChange={() => undefined} onPick={() => undefined} startTs={T0} endTs={T0 + 2_000} />);

  it('「N 拍」带「拍」的释义入口，后面接「每格一拍 · 点格定位到对话」', () => {
    const html = render('single');
    expect(html).toMatch(new RegExp(`class="cpm-beat-term"[^>]*>${zh.replay.summary.units(3)}</span> · ${zh.replay.timeline.cellHint}`));
  });

  it('单行出泳道图例；五轨出五轨图例（AI 幕后的 think 读作「后台在跑」），两者不同时出', () => {
    const single = render('single');
    expect(single).not.toContain('cpm-track-legend');
    expect(single).toContain(`>${zh.replay.timeline.lanes.listen}<`);
    const tracks = render('tracks');
    expect(tracks).toContain('cpm-track-legend');
    for (const key of ['camera', 'screen', 'voiced', 'delegate', 'backfill'] as const) expect(tracks).toContain(zh.chat.voiceBar.legend[key]);
    expect(tracks).toContain(zh.replay.timeline.lanes.think);
    expect(tracks).not.toContain(`>${zh.chat.voiceBar.legend.think}<`);
    for (const head of Object.values(zh.chat.unitTimeline.tracks)) expect(tracks).toContain(`>${head}<`);
  });
});
