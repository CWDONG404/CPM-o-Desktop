import { describe, expect, it } from 'vitest';
import type { RotationHost, SessionRotationMessage, SessionRotationRecord } from '@cpmo/protocol';
import { adaptiveRotationPlan } from '../src/plugins/session-rotation/adaptive-policy';
import { rotationConfigSpec } from '../src/plugins/session-rotation/spec';
import { UsageMeter, type RotationExternalUsage } from '../src/plugins/session-rotation/usage-meter';
import { RotationOrchestrator } from '../src/plugins/session-rotation/orchestrator';
import { RecentStrategy } from '../src/plugins/session-rotation/strategies/recent';

const cfg = { ...rotationConfigSpec.defaults, enabled: true };
const external = (over: Partial<RotationExternalUsage> = {}): RotationExternalUsage => ({
  tokens: 500, initialTokens: 500, reportedTokens: 500, source: 'server', contextTokens: 8192,
  tokensPerSecond: 50, ...over,
});
const unit = { type: 'input.append', input_id: 'unit_001', input: { audio: 'AAAA', input_id: 'unit_001' } } as const;

describe('adaptive rotation policy', () => {
  it('keeps configured thresholds as ceilings and reserves space before the hard cache limit', () => {
    const plan = adaptiveRotationPlan({ config: cfg, capacity: 8192, tokens: 7600,
      tokensPerSecond: 100, compressionSec: 20, cutoverSec: 3 });
    expect(plan.reservedTokens).toBe(1000);
    expect(plan.forceTokens).toBe(7192);
    expect(plan.triggerTokens).toBeLessThan(cfg.triggerRatio * 8192);
    expect(plan.forceWaitSec).toBe(0);
  });

  it('starts earlier when compression or growth is slower/faster respectively', () => {
    const input = { config: cfg, capacity: 32768, tokens: 20000,
      tokensPerSecond: 100, compressionSec: 10, cutoverSec: 3 };
    const baseline = adaptiveRotationPlan(input);
    expect(adaptiveRotationPlan({ ...input, compressionSec: 60 }).triggerTokens).toBeLessThan(baseline.triggerTokens);
    expect(adaptiveRotationPlan({ ...input, tokensPerSecond: 200 }).triggerTokens).toBeLessThan(baseline.triggerTokens);
    expect(adaptiveRotationPlan({ ...input, tokensPerSecond: Infinity }).tokensPerSecond).toBe(0);
  });

  it('reads real occupancy including init, and uses the smaller endpoint/user capacity', () => {
    let usage = external({ tokens: 7000, reportedTokens: 7000 });
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', externalUsage: () => usage });
    expect(meter.snapshot()).toMatchObject({ tokens: 7000, bodyTokens: 6500, contextTokens: 8192, reportedTokens: 7000 });
    usage = external({ contextTokens: 32768 });
    const capped = new UsageMeter({ config: () => ({ ...cfg, contextTokens: 4096 }),
      mediaMode: () => 'audio', externalUsage: () => usage });
    expect(capped.snapshot().contextTokens).toBe(4096);
  });

  it('keeps sent growth on top of real occupancy and reads new-connection accounting after reset', () => {
    let usage = external({ tokens: 7200, reportedTokens: 7100, source: 'local-estimate' });
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', externalUsage: () => usage });
    expect(meter.snapshot().tokens).toBe(7200);
    usage = external({ tokens: 340, initialTokens: 300, reportedTokens: 340 });
    meter.reset(2, { baseChars: 2000 });
    expect(meter.snapshot()).toMatchObject({ generation: 2, tokens: 340, bodyTokens: 40 });
  });

  it('conservatively reserves hidden non-spoken work only without actual reports', () => {
    const usage = external({ tokens: 520, reportedTokens: undefined, source: 'local-estimate' });
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', externalUsage: () => usage });
    meter.observeOutbound(unit);
    expect(meter.snapshot().tokens).toBe(648);
    const legacy = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio' });
    legacy.observeOutbound(unit);
    expect(legacy.snapshot().tokens).toBe(20);
  });

  it('keeps the original estimate on endpoints that declare neither capacity nor usage', () => {
    const usage = external({ tokens: 520, reportedTokens: undefined, source: 'local-estimate', contextTokens: undefined });
    const meter = new UsageMeter({ config: () => ({ ...cfg, contextTokens: 32768 }), mediaMode: () => 'audio',
      externalUsage: () => usage, contextLimits: () => ({}) });
    for (let i = 0; i < 120; i++) meter.observeOutbound(unit);
    const snapshot = meter.snapshot();
    expect(snapshot.tokens).toBe(500 + 120 * 20);
    expect(snapshot.adaptive?.triggerTokens).toBe(Math.floor(cfg.triggerRatio * 32768));
  });

  it('retains complete init accounting when SDK estimates are unavailable, including after cutover', () => {
    let initial = { type: 'session.init', protocol_version: '4', mode: 'full_duplex', fc_duplex: true,
      generate_audio: true, system: { segments: [{ kind: 'text', text: 'abcd'.repeat(100) }], tools: [] } } as const;
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio',
      contextLimits: () => ({ contextTokens: 8192 }), initialEvent: () => initial as any });
    meter.observeOutbound(initial as any);
    meter.observeOutbound(unit);
    expect(meter.snapshot().tokens).toBe(249);
    initial = { ...initial, system: { ...initial.system, segments: [{ kind: 'text', text: 'abcd'.repeat(200) }] } };
    meter.reset(2, { baseChars: 2 });
    expect(meter.snapshot()).toMatchObject({ tokens: 201, bodyTokens: 0, contextTokens: 8192 });
  });

  it('clamps watchdog duration, rejects malformed limits, and learns timing across generations', () => {
    const clock = { now: 1000 };
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', now: () => clock.now,
      externalUsage: () => external(), contextLimits: () => ({ contextTokens: NaN, maxSessionSec: 60 }) });
    clock.now += 30000;
    expect(meter.snapshot()).toMatchObject({ contextTokens: 8192, timeRatio: .5 });
    meter.recordCompression(60000);
    meter.recordCutover(15000);
    meter.reset(2);
    expect(meter.snapshot().adaptive?.compressionLeadSec).toBe(90);
  });

  it('shortens a pending forced compression wait as cache headroom falls', async () => {
    let usage = external({ tokens: 7700, reportedTokens: 7700, tokensPerSecond: 10 });
    const clock = { now: 100000 };
    const frames: SessionRotationMessage[] = [];
    const records: unknown[] = [];
    let generation = 1;
    const host: RotationHost = { sessionId: 'adaptive-test', mediaMode: 'audio', startedAt: clock.now,
      generation: () => generation,
      snapshot: () => ({ aiSpeaking: true, pendingToolCall: false, openToolCalls: 0,
        pendingForegroundToolCall: false, runningDelegations: [], lastUserSpeechAt: clock.now,
        lastUserInputAt: null, backendReady: true, lastUnitIndex: 1 }),
      cutover: async () => {
        generation++;
        usage = external({ tokens: 300, initialTokens: 300, reportedTokens: 300, tokensPerSecond: 0 });
        return { generation, initChars: 200, latencyMs: 100 };
      }, emit: frame => frames.push(frame) };
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio', externalUsage: () => usage, now: () => clock.now });
    const orchestrator = new RotationOrchestrator({ host, config: () => cfg, meter,
      strategies: { recent: new RecentStrategy(), text: { name: 'text', compress: async () => new Promise(() => {}) } },
      readTimeline: () => ({ lines: [], userLines: 0, lastTranscriptId: 0 }), drain: async () => {},
      store: { insert: value => { records.push(value); return { ...value, id: 'test', createdAt: clock.now } as SessionRotationRecord; } },
      trace: () => {}, now: () => clock.now });
    try {
      meter.refresh();
      expect(orchestrator.currentPhase).toBe('compressing');
      usage = external({ tokens: 8110, reportedTokens: 8110, tokensPerSecond: 10 });
      clock.now += 100;
      meter.refresh();
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(records).toHaveLength(1);
      expect(frames.at(-1)).toMatchObject({ phase: 'switched', trigger: 'force', generation: 2 });
      expect(meter.snapshot()).toMatchObject({ tokens: 300, contextTokens: 8192 });
    } finally { orchestrator.dispose(); }
  });

  it('does not loop on an init that already occupies the forced threshold', () => {
    const meter = new UsageMeter({ config: () => cfg, mediaMode: () => 'audio',
      externalUsage: () => external({ tokens: 8000, initialTokens: 8000, reportedTokens: 8000 }) });
    expect(meter.snapshot().bodyTokens).toBe(0);
    expect(meter.snapshot().adaptive!.forceTokens).toBeLessThan(8000);
  });
});
