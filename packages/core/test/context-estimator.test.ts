import { describe, expect, it, vi } from 'vitest';
import { LocalContextEstimator, reportedContextTokens } from '../src/plugins/o5-adapter/context-estimator';
import { SdkTokenCounter, type TextTokenCounter } from '../src/plugins/o5-adapter/token-counter';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const counter: TextTokenCounter = { count: async ({ texts }) => ({ tokens: texts.join('').length, method: 'sdk' }) };
const init = { type: 'session.init', payload: { system: { segments: [{ kind: 'text', text: 'hello' }], tools: [] } } };
const audio = (video = false) => ({ type: 'input.append', input: {
  audio: Buffer.alloc(64000).toString('base64'), ...(video ? { video_frames: ['image'] } : {}),
} });

describe('local context estimate', () => {
  it('counts v4 standalone, PCM and string tool results across standby promotion', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.input(init);
    e.input({ type: 'input.standalone_event', content: 'hello' });
    e.input({ type: 'input.tool_result', content: 'done' });
    e.input({ type: 'input.append', input: { audio_base64: Buffer.alloc(64000).toString('base64'), sample_rate: 16000 } });
    await e.settle();
    expect(e.usage?.tokens).toBe(Math.ceil((14 + 9 + 10 + 20) * 1.1));
    const onChange = vi.fn(); e.onChange(onChange);
    e.input({ type: 'input.standalone_event', content: 'next' });
    await e.settle();
    expect(onChange).toHaveBeenCalled();
    expect(e.usage?.initialTokens).toBe(Math.ceil(14 * 1.1));
  });
  it('counts sent audio/video, leaves new sessions independent and ignores ASR payloads', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.input(init); await tick();
    expect(e.usage?.tokens).toBe(Math.ceil(14 * 1.1));
    e.input(audio()); e.input(audio(true)); e.input({ type: 'transcript.delta', text: 'not sent to model' });
    await tick();
    expect(e.usage?.tokens).toBe(Math.ceil((14 + 20 + 88) * 1.1));
    const next = new LocalContextEstimator(counter, () => {});
    next.input(init); await tick();
    expect(next.usage?.tokens).toBe(Math.ceil(14 * 1.1));
  });

  it('does not expose provisional bytes while SDK is pending', async () => {
    let release!: (value: { tokens: number; method: 'sdk' }) => void;
    const e = new LocalContextEstimator({ count: () => new Promise((resolve) => { release = resolve; }) }, () => {});
    e.input(init); await tick(); expect(e.usage).toBeUndefined();
    release({ tokens: 5, method: 'sdk' }); await tick();
    expect(e.usage?.tokens).toBe(8);
  });

  it.each([
    {}, { model: { llm_static_cache: 32768 } }, { context_usage: { llm_cache_len: 32768 } },
  ])('keeps pending SDK usage unavailable after a legacy/cap-only created frame: %j', async (created) => {
    let release!: (value: { tokens: number; method: 'sdk' }) => void;
    const e = new LocalContextEstimator({ count: () => new Promise((resolve) => { release = resolve; }) }, () => {});
    e.input(init); await tick();
    e.created(created);
    e.setLimits({ contextTokens: 32768, maxSessionSec: 3600 });
    expect(e.limits).toEqual({ contextTokens: 32768, maxSessionSec: 3600 });
    expect(e.usage).toBeUndefined();
    release({ tokens: 5, method: 'sdk' }); await e.settle();
    expect(e.usage).toMatchObject({ tokens: 8, initialTokens: 8, contextTokens: 32768, textCounting: 'sdk' });
  });

  it('anchors to server occupancy and estimates only subsequent growth', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.input(init); e.input(audio());
    e.output({ type: 'response.unit.committed', unit_index: 1, metrics: { context_tokens: 100 } });
    await tick(); expect(e.usage).toMatchObject({ tokens: 100, source: 'server' });
    e.input(audio()); await tick();
    expect(e.usage).toMatchObject({ tokens: 122, source: 'local-estimate' });
    e.output({ type: 'response.unit.committed', unit_index: 2, metrics: { kv_cache_length: 105 } });
    await tick(); expect(e.usage).toMatchObject({ tokens: 105, source: 'server' });
    expect(reportedContextTokens({ kv_cache_length: -1, context_tokens: 3 })).toBe(3);
  });

  it('exposes created/committed actuals immediately despite pending SDK work', async () => {
    let release!: (value: { tokens: number; method: 'sdk' }) => void;
    let first = true;
    const changed = vi.fn();
    const e = new LocalContextEstimator({ count: (input) => {
      if (!first) return counter.count(input);
      first = false;
      return new Promise((resolve) => { release = resolve; });
    } }, changed);
    e.input(init); await tick();
    e.created({ context_usage: { llm_position: 70, llm_cache_len: 200 }, model: { llm_static_cache: 128 } });
    expect(e.usage).toMatchObject({ tokens: 70, reportedTokens: 70, initialTokens: 70, contextTokens: 128 });
    e.input({ type: 'input.standalone_event', content: 'abc' });
    expect(e.usage).toMatchObject({ tokens: 78, textCounting: 'utf8-bytes', source: 'local-estimate' });
    e.output({ type: 'response.unit.committed', unit_index: 1, context_usage: { llm_position: 100 } });
    expect(e.usage).toMatchObject({ tokens: 100, reportedTokens: 100, source: 'server' });
    expect(changed).toHaveBeenCalled();
    release({ tokens: 5, method: 'sdk' }); await e.settle();
    expect(e.usage).toMatchObject({ tokens: 100, initialTokens: 70, textCounting: 'sdk' });
    e.input(audio()); await e.settle();
    expect(e.usage?.tokens).toBe(122);
  });

  it('never regresses or reanchors on duplicate/out-of-order actual reports', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.created({ context_usage: { llm_position: 0, llm_cache_len: 1000 } });
    e.output({ type: 'response.unit.committed', unit_index: 5, context_usage: { llm_position: 100 } });
    e.input(audio()); await e.settle();
    for (const [index, position] of [[5, 110], [4, 120], [6, 80], [7, 100]]) {
      e.output({ type: 'response.unit.committed', unit_index: index, context_usage: { llm_position: position } });
    }
    expect(e.usage).toMatchObject({ reportedTokens: 100, tokens: 122, initialTokens: 0 });
    e.created({ context_usage: { llm_position: 0, llm_cache_len: 2000 } });
    expect(e.usage).toMatchObject({ reportedTokens: 100, tokens: 122, initialTokens: 0, contextTokens: 1000 });
    const next = new LocalContextEstimator(counter, () => {});
    next.created({ context_usage: { llm_position: 1 } });
    expect(next.usage).toMatchObject({ reportedTokens: 1, initialTokens: 1 });
  });

  it('averages finite actual wall growth, excluding estimates and same-tick spikes', async () => {
    let now = 0;
    const e = new LocalContextEstimator(counter, () => {}, () => now);
    e.created({ context_usage: { llm_position: 10 } });
    e.output({ type: 'response.unit.committed', unit_index: 1, metrics: { kv_cache_length: 20 } });
    expect(e.usage?.tokensPerSecond).toBeUndefined();
    now = 2000;
    e.output({ type: 'response.unit.committed', unit_index: 2, metrics: { kv_cache_length: 50 } });
    expect(e.usage?.tokensPerSecond).toBe(20);
    e.input(audio()); await e.settle();
    expect(e.usage?.tokensPerSecond).toBe(20);
    now = 4000;
    e.output({ type: 'response.unit.committed', unit_index: 3, metrics: { kv_cache_length: 60 } });
    expect(e.usage?.tokensPerSecond).toBe(12.5);
  });

  it('lets a one-off burst age out of the growth window instead of pinning the peak', () => {
    let now = 0;
    const e = new LocalContextEstimator(counter, () => {}, () => now, false);
    e.created({ context_usage: { llm_position: 3000, llm_cache_len: 32768 } });
    let position = 3000;
    const rates: Record<number, number | undefined> = {};
    for (let unit = 1; unit <= 60; unit++) {
      now = unit * 1000;
      position += unit === 10 ? 40 + 640 : 40;
      e.output({ type: 'response.unit.committed', unit_index: unit, context_usage: { llm_position: position } });
      rates[unit] = e.usage?.tokensPerSecond;
    }
    expect(rates[9]).toBe(40);
    expect(rates[10]).toBe(104);
    expect(rates[60]).toBe(40);
  });

  it('validates actual zero, safe integers and positive caps without numeric coercion', () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.created({ context_usage: { llm_position: 0, llm_cache_len: 0 }, model: { llm_static_cache: '128k' } });
    expect(e.usage).toMatchObject({ reportedTokens: 0, initialTokens: 0 });
    expect(e.limits).toEqual({});
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '100']) {
      e.output({ type: 'response.unit.committed', context_usage: { llm_position: invalid, llm_cache_len: invalid } } as any);
    }
    expect(e.usage?.reportedTokens).toBe(0);
    expect(e.limits).toEqual({});
    e.output({ type: 'response.unit.committed', metrics: { kv_cache_length: 20 }, context_usage: { llm_position: -1 } });
    expect(e.usage?.reportedTokens).toBe(20);
  });

  it('ignores contradictory position/cap pairs and falls back to actual metrics without poisoning limits', () => {
    const e = new LocalContextEstimator(counter, () => {});
    e.created({ context_usage: { llm_position: 100, llm_cache_len: 80 }, metrics: { kv_cache_length: 40 },
      model: { llm_static_cache: 32768 } });
    expect(e.usage).toMatchObject({ reportedTokens: 40, initialTokens: 40, contextTokens: 32768 });
    e.output({ type: 'response.unit.committed', unit_index: 1, context_usage: { llm_position: 999, llm_cache_len: 1 },
      metrics: { kv_cache_length: 70 } });
    expect(e.usage).toMatchObject({ reportedTokens: 70, tokens: 70, contextTokens: 32768 });
    e.output({ type: 'response.unit.committed', unit_index: 2, context_usage: { llm_position: 1000, llm_cache_len: 2 } });
    expect(e.usage?.reportedTokens).toBe(70);
    expect(e.limits).toEqual({ contextTokens: 32768 });
    e.output({ type: 'response.unit.committed', unit_index: 3, context_usage: { llm_position: 80, llm_cache_len: 80 } });
    expect(e.usage).toMatchObject({ reportedTokens: 80, tokens: 80, contextTokens: 80 });
  });

  it('counts tool output once and estimates audio-only spoken output without tokenizing base64', async () => {
    const count = vi.fn(counter.count);
    const e = new LocalContextEstimator({ count }, () => {});
    e.input(init); e.input(audio());
    e.output({ type: 'response.tool_call.delta', tool_call_id: 't', args_delta: 'abc' });
    e.output({ type: 'response.tool_call.done', tool_call_id: 't', name: 'tool', args_raw: 'abc' });
    e.output({ type: 'response.spoken.delta', text: '', audio: Buffer.alloc(96000).toString('base64') });
    e.output({ type: 'response.unit.committed', unit_index: 1 });
    e.output({ type: 'response.unit.committed', unit_index: 1 });
    await tick();
    expect(e.usage?.tokens).toBe(Math.ceil((14 + 20 + 3 + 2 + 10) * 1.1));
    expect(count).toHaveBeenCalledTimes(2);
  });

  it('counts the semantic-v5 wire shapes: audio_base64 / standalone_event.content / string tool_result.content', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    const wav = { kind: 'audio', audio: { source: 'base64', format: 'wav', data: Buffer.alloc(1000).toString('base64') } };
    e.input({ type: 'session.init', payload: { protocol_version: '4', fc_duplex: true, system: { segments: [{ kind: 'text', text: 'hello' }, wav], tools: [] } } });
    await tick();
    // 'system\n' + 'hello' = 12 字符 + 2 包装 + 256 参考音频预留
    expect(e.usage?.tokens).toBe(Math.ceil(270 * 1.1));
    e.input({ type: 'input.append', input: { input_id: 'unit_001', audio_base64: Buffer.alloc(64000).toString('base64'), sample_rate: 16000 } });
    e.input({ type: 'input.standalone_event', content: 'abcd', event_id: 'typed-1' });
    e.input({ type: 'input.tool_result', tool_call_id: 't', content: 'xyz' });
    await tick();
    expect(e.usage?.tokens).toBe(Math.ceil((270 + 20 + 8 + 9) * 1.1));
  });

  it('v4 fc_duplex=false shim: the server reads system_prompt only, so segment text is not counted twice', async () => {
    const e = new LocalContextEstimator(counter, () => {});
    const wav = { kind: 'audio', audio: { source: 'base64', format: 'wav', data: 'AAAA' } };
    e.input({ type: 'session.init', payload: { fc_duplex: false, system: { segments: [{ kind: 'text', text: 'hello' }, wav], tools: [] }, system_prompt: 'hello' } });
    await tick();
    expect(e.usage?.tokens).toBe(Math.ceil(270 * 1.1));
  });

  it('supports plain init and exposes tokenizer failures as byte estimates', async () => {
    const warn = vi.fn();
    const sdk = new SdkTokenCounter('/nonexistent/o5-python', warn);
    const e = new LocalContextEstimator(sdk, () => {});
    e.input({ type: 'session.init', payload: { system_prompt: 'hello' } });
    await vi.waitFor(() => expect(e.usage).toMatchObject({ tokens: 16, textCounting: 'utf8-bytes' }));
    expect(warn).toHaveBeenCalledTimes(1);
    sdk.stop();
  });
});
