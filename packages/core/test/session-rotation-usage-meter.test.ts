/**
 * 会话切换 · 计量（UsageMeter）与文本估算：
 * - 每 unit：8 + 12·有音频 + 68·视频帧数（默认系数）；session.init 基数按 system 文本 + 工具 JSON 折算，再次 init 以最新为准；
 * - 口播 delta 文本折算 + 收束拍补标记并不低于每秒口播系数；think / tool_call 参数折算，delta 与 done 不重复计；
 * - ratio = max(token / 上限, 本代时长 / 看门狗)；reset 清零换代（可按新 init 字数预估基数）。
 */
import { describe, expect, it } from 'vitest';
import type { O5ClientEvent, O5ServerEvent } from '@cpmo/protocol';
import { rotationConfigSpec, type RotationConfig } from '../src/plugins/session-rotation/spec';
import { UsageMeter } from '../src/plugins/session-rotation/usage-meter';
import { clip, estimateTextTokens, formatRelative, parseRelative } from '../src/plugins/session-rotation/text-estimate';

const config = (over: Partial<RotationConfig> = {}): RotationConfig => ({ ...rotationConfigSpec.defaults, ...over });

function meter(over: Partial<RotationConfig> = {}, mediaMode: 'audio' | 'video' = 'audio', clock = { now: 1_000_000 }): UsageMeter {
  return new UsageMeter({ config: () => config(over), mediaMode: () => mediaMode, now: () => clock.now });
}

const unit = (frames = 0): O5ClientEvent => ({
  type: 'input.append',
  input_id: 'unit_001',
  input: { audio: 'AAAA', input_id: 'unit_001', ...(frames > 0 ? { video_frames: Array.from({ length: frames }, () => 'ZmFrZQ==') } : {}) },
});

const init = (text: string): O5ClientEvent => ({
  type: 'session.init',
  protocol_version: '3',
  mode: 'full_duplex',
  fc_duplex: true,
  generate_audio: true,
  system: { segments: [{ kind: 'text', text }], tools: [] },
});

describe('文本估算', () => {
  it('中文 ÷ 1.6 + 其余 ÷ 4，合并后向上取整；空串 0', () => {
    expect(estimateTextTokens('', 1.6)).toBe(0);
    expect(estimateTextTokens('你好世界', 1.6)).toBe(3); // 2.5 → 3
    expect(estimateTextTokens('abcd', 1.6)).toBe(1);
    expect(estimateTextTokens('{"message":"查天气"}', 1.6)).toBe(6); // 3/1.6 + 14/4 = 5.375 → 6
  });

  it('相对时间：MM:SS，≥ 60 分钟 H:MM:SS；解析互逆；截断带省略号', () => {
    expect(formatRelative(65)).toBe('01:05');
    expect(formatRelative(3725)).toBe('1:02:05');
    expect(parseRelative('01:05')).toBe(65);
    expect(parseRelative('1:02:05')).toBe(3725);
    expect(parseRelative('abc')).toBeUndefined();
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(clip('ab  cd', 10)).toBe('ab cd');
  });
});

describe('UsageMeter', () => {
  it('音频 unit = 20 token；视频每帧 +68', () => {
    const m = meter({ contextTokens: 1_000 });
    m.observeOutbound(unit());
    expect(m.snapshot().tokens).toBe(20);
    m.observeOutbound(unit(1));
    expect(m.snapshot().tokens).toBe(108);
    m.observeOutbound(unit(2));
    expect(m.snapshot().tokens).toBe(264);
  });

  it('session.init 作为本代基数（system 文本 + 工具 JSON），再次 init 替换而非累加', () => {
    const m = meter();
    m.observeOutbound(init('你好世界')); // 3 + JSON '[]' 1
    expect(m.snapshot().tokens).toBe(4);
    m.observeOutbound(unit());
    expect(m.snapshot().tokens).toBe(24);
    m.observeOutbound(init('你好')); // 2 + 1
    expect(m.snapshot().tokens).toBe(23);
  });

  it('口播：delta 文本折算，收束拍补 1 个标记且每拍不低于 speakTokPerSec；listen 收束不补', () => {
    const m = meter();
    m.observeServerEvent({ type: 'response.spoken.delta', text: '明天北京晴' }); // 4
    m.observeServerEvent({ type: 'response.spoken.end', reason: 'turn_eos' }); // +1，4 ≥ 3.6 不补
    expect(m.snapshot().tokens).toBe(5);
    m.observeServerEvent({ type: 'response.spoken.delta', text: '好' }); // 1
    m.observeServerEvent({ type: 'response.spoken.end', reason: 'slot_eos' }); // +1 + ceil(3.6-1)=3
    expect(m.snapshot().tokens).toBe(10);
    m.observeServerEvent({ type: 'response.spoken.end', reason: 'listen' });
    expect(m.snapshot().tokens).toBe(10);
  });

  it('think / tool_call 参数文本折算；收到过 delta 的 tool_call 在 done 时不按 args_raw 重复计', () => {
    const m = meter();
    m.observeServerEvent({ type: 'response.think.delta', delta: 'abcdefgh' }); // 2
    m.observeServerEvent({ type: 'response.tool_call.begin', tool_call_id: 'tc1', name: 'delegate_task' }); // 13/4 → 4
    m.observeServerEvent({ type: 'response.tool_call.delta', tool_call_id: 'tc1', args_delta: '{"a":1}' }); // 7/4 → 2
    m.observeServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc1', name: 'delegate_task', args_raw: '{"a":1}' }); // 0
    expect(m.snapshot().tokens).toBe(8);
    m.observeServerEvent({ type: 'response.tool_call.done', tool_call_id: 'tc2', name: 'delegate_task', args_raw: '{"message":"查天气"}' }); // 6
    expect(m.snapshot().tokens).toBe(14);
    const ignored: O5ServerEvent = { type: 'response.unit.committed', unit_index: 3 };
    m.observeServerEvent(ignored);
    expect(m.snapshot().tokens).toBe(14);
  });

  it('ratio 取 token 占比与时长占比的较大者；视频看门狗 1200s', () => {
    const clock = { now: 1_000_000 };
    const m = meter({ contextTokens: 100 }, 'audio', clock);
    for (let i = 0; i < 5; i += 1) m.observeOutbound(unit());
    expect(m.snapshot().ratio).toBeCloseTo(1, 5);
    const byTime = meter({}, 'audio', clock);
    clock.now += 1_200_000;
    expect(byTime.snapshot().ratio).toBeCloseTo(0.5, 5);
    expect(byTime.snapshot().elapsedSec).toBe(1_200);
    const video = meter({}, 'video', { now: 1_000_000 });
    expect(video.snapshot().ratio).toBe(0);
  });

  it('reset 清零换代：可按新 init 字数预估基数；时长从头算；监听器收到快照并可退订', () => {
    const clock = { now: 1_000_000 };
    const m = meter({}, 'audio', clock);
    const seen: number[] = [];
    const off = m.onChange((snapshot) => seen.push(snapshot.tokens));
    m.observeOutbound(unit());
    clock.now += 600_000;
    m.reset(2, { baseChars: 160 }); // 160 中文字 / 1.6 = 100
    const snapshot = m.snapshot();
    expect(snapshot.generation).toBe(2);
    expect(snapshot.tokens).toBe(100);
    expect(snapshot.elapsedSec).toBe(0);
    expect(seen).toEqual([20, 100]);
    off();
    m.observeOutbound(unit());
    expect(seen).toEqual([20, 100]);
  });
});
