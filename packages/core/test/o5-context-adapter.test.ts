import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';
import * as bridgePlugin from '../src/plugins/interaction-bridge';
import type { ContextLimits } from '../src/plugins/o5-adapter/context-limits';
import type { TextTokenCounter } from '../src/plugins/o5-adapter/token-counter';
import { UsageMeter } from '../src/plugins/session-rotation/usage-meter';
import { rotationConfigSpec } from '../src/plugins/session-rotation/spec';

const probe = vi.hoisted(() => vi.fn());
vi.mock('../src/plugins/o5-adapter/context-limits', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/plugins/o5-adapter/context-limits')>(), fetchContextLimits: probe,
}));
const contexts: Context[] = [];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function createCtx(estimate = true, dialect = 'semantic-v4',
  tokenCounter: TextTokenCounter = { count: async () => ({ tokens: 3, method: 'sdk' }) }): Promise<Context> {
  const ctx = new Context();
  contexts.push(ctx);
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  for (const [key, value] of Object.entries({ backendWsUrl: 'wss://o5.invalid/e/model/v1/realtime', backendToken: 'test-token',
    tlsInsecureSkipVerify: true, contextEstimateEnabled: estimate, dialect })) ctx.configCenter.set('o5-adapter', key, value);
  ctx.plugin(o5AdapterPlugin, { tokenCounter });
  await tick();
  return ctx;
}

beforeEach(() => { probe.mockReset(); probe.mockResolvedValue({}); });
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.stop(); });

describe('MiniCPM-o 5.5 adapter context telemetry', () => {
  it('does not expose pending init as body growth or consume the bridge fresh-context check on cap-only created', async () => {
    let release!: (value: { tokens: number; method: 'sdk' }) => void;
    const ctx = await createCtx(true, 'semantic-v4', { count: () => new Promise((resolve) => { release = resolve; }) });
    ctx.plugin(bridgePlugin); await tick();
    ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 20000);
    const duplex = ctx.interactionBridge.createDuplex() as any;
    duplex.backendUp = true;
    duplex.freshContextCheck = true;
    duplex.handoff = new AbortController();
    const meter = new UsageMeter({ config: () => rotationConfigSpec.defaults, mediaMode: () => 'audio', now: () => 0,
      externalUsage: () => ctx.o5.contextUsage, contextLimits: () => ctx.o5.contextLimits });
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    for (const handler of (ctx.o5.ws as any).rawHandlers) handler('in', {
      type: 'session.init', payload: { system: { segments: [{ kind: 'text', text: 'x'.repeat(40000) }], tools: [] } },
    });
    await tick();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'legacy', model: { llm_static_cache: 32768 } });
    await tick();
    expect(ctx.o5.contextLimits).toEqual({ contextTokens: 32768 });
    expect(ctx.o5.contextUsage).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
    expect(meter.snapshot()).toMatchObject({ tokens: 0, bodyTokens: 0, contextTokens: 32768 });
    duplex.considerSessionRotation({ type: 'response.unit.committed', unit_index: 0 });
    expect(duplex.freshContextCheck).toBe(true);
    expect(duplex.rotationRequested).toBe(false);
    expect(duplex.handoff.signal.aborted).toBe(false);
    release({ tokens: 10, method: 'sdk' }); await tick();
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 14, initialTokens: 14 });
    expect(meter.snapshot().bodyTokens).toBe(0);
    duplex.considerSessionRotation({ type: 'response.unit.committed', unit_index: 0 });
    expect(duplex.freshContextCheck).toBe(false);
    expect(duplex.rotationRequested).toBe(false);
    expect(duplex.handoff.signal.aborted).toBe(false);
  });

  it('makes actual usage immediately readable but notifies after semantic metrics reach the fresh-context check', async () => {
    const ctx = await createCtx(false);
    ctx.plugin(bridgePlugin); await tick();
    ctx.configCenter.set('interaction', 'sessionContextTokenLimit', 20000);
    const duplex = ctx.interactionBridge.createDuplex() as any;
    duplex.backendUp = true;
    duplex.freshContextCheck = true;
    duplex.handoff = new AbortController();
    const order: string[] = [];
    ctx.o5.onServerEvent((event) => {
      order.push('semantic');
      expect(ctx.o5.contextUsage?.reportedTokens).toBe(20000);
      duplex.considerSessionRotation(event);
    });
    ctx.o5.onContextUsage(() => {
      order.push('usage');
      duplex.considerSessionRotation({ type: 'response.context.usage', metrics: {}, boundary: false });
    });
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', metrics: { kv_cache_length: 20000 } });
    expect(order).toEqual(['semantic', 'usage']);
    expect(duplex.handoff.signal.aborted).toBe(true);
    expect(duplex.handoff.signal.reason.message).toContain('首个上下文用量');
  });

  it('does not publish a deferred old usage notification after a semantic subscriber replaces the transport', async () => {
    const ctx = await createCtx(false);
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    ctx.o5.onServerEvent(() => ctx.o5.resetTransport());
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', metrics: { kv_cache_length: 70 } });
    expect(ctx.o5.contextUsage).toBeUndefined();
    expect(changed).not.toHaveBeenCalled();
  });

  it('reports actual usage/limits with local estimation disabled and notifies after limits', async () => {
    const ctx = await createCtx(false);
    const changed = vi.fn();
    ctx.o5.onContextUsage(changed);
    probe.mockResolvedValue({ contextTokens: 16384, maxSessionSec: 600 });
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'created', context_usage: { llm_position: 0, llm_cache_len: 8192 } });
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 0, initialTokens: 0, reportedTokens: 0, contextTokens: 8192 });
    expect(changed).toHaveBeenCalled();
    await tick();
    expect(ctx.o5.contextLimits).toEqual({ contextTokens: 8192, maxSessionSec: 600 });
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', unit_index: 1, context_usage: { llm_position: 70, llm_cache_len: 4096 } });
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 70, reportedTokens: 70, initialTokens: 0, contextTokens: 4096 });
    expect(changed.mock.lastCall?.[0]).toMatchObject({ tokens: 70, contextTokens: 4096 });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ headers: { Authorization: 'Bearer test-token' }, tlsInsecureSkipVerify: true }));
  });

  it('uses a non-blocking info fallback for old created frames, independently of estimation', async () => {
    const ctx = await createCtx(false);
    let resolve!: (limits: ContextLimits) => void;
    probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'old-endpoint' });
    expect(ctx.o5.contextLimits).toEqual({});
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', unit_index: 1, metrics: { kv_cache_length: 99 } });
    expect(ctx.o5.contextUsage?.reportedTokens).toBe(99);
    resolve({ contextTokens: 4096, maxSessionSec: 300 }); await tick();
    expect(ctx.o5.contextLimits).toEqual({ contextTokens: 4096, maxSessionSec: 300 });
    expect(changed.mock.lastCall?.[0]).toMatchObject({ reportedTokens: 99, contextTokens: 4096 });
  });

  it('ignores retired transport callbacks and late info probes', async () => {
    const ctx = await createCtx();
    let resolve!: (limits: ContextLimits) => void;
    probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const old = ctx.o5.ws;
    old.dispatch({ type: 'session.created', session_id: 'old', context_usage: { llm_position: 100 } });
    const lifecycle = [...(old as any).lifecycleHandlers];
    const events = [...(old as any).handlers];
    ctx.o5.resetTransport();
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    for (const handler of lifecycle) handler({ type: 'session.created', sessionId: 'late', raw: {
      context_usage: { llm_position: 999, llm_cache_len: 1 } } });
    for (const handler of events) handler({ type: 'response.unit.committed', unit_index: 3, metrics: { kv_cache_length: 1000 } });
    resolve({ contextTokens: 1, maxSessionSec: 1 }); await tick();
    expect(ctx.o5.contextUsage).toBeUndefined();
    expect(ctx.o5.contextLimits).toEqual({});
    expect(changed).not.toHaveBeenCalled();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'new', context_usage: { llm_position: 2, llm_cache_len: 4096 } });
    expect(ctx.o5.contextUsage).toMatchObject({ reportedTokens: 2, initialTokens: 2 });
  });

  it('ignores a pending SDK completion after transport replacement', async () => {
    let release!: (value: { tokens: number; method: 'sdk' }) => void;
    const ctx = await createCtx(true, 'semantic-v4', { count: () => new Promise((resolve) => { release = resolve; }) });
    for (const handler of (ctx.o5.ws as any).rawHandlers) handler('in', {
      type: 'session.init', payload: { system: { segments: [{ kind: 'text', text: 'hello' }], tools: [] } },
    });
    await tick();
    ctx.o5.resetTransport();
    ctx.o5.ws.dispatch({ type: 'session.created', session_id: 'new', context_usage: { llm_position: 7, llm_cache_len: 4096 } });
    await tick();
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    release({ tokens: 10000, method: 'sdk' }); await tick();
    expect(changed).not.toHaveBeenCalled();
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 7, reportedTokens: 7, initialTokens: 7 });
  });

  it('retains standby accounting/capabilities and a pending info probe across promotion', async () => {
    const ctx = await createCtx();
    let resolve!: (limits: ContextLimits) => void;
    probe.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const prepared = ctx.o5.createPreparedSession();
    prepared.ws.dispatch({ type: 'session.created', session_id: 'standby', context_usage: { llm_position: 10, llm_cache_len: 8192 },
      model: { llm_static_cache: 4096 } });
    prepared.ws.dispatch({ type: 'response.unit.committed', unit_index: 0, context_usage: { llm_position: 80 } });
    const changed = vi.fn(); ctx.o5.onContextUsage(changed);
    const retired = ctx.o5.adoptPreparedSession(prepared);
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 80, reportedTokens: 80, initialTokens: 10, contextTokens: 4096 });
    expect(ctx.o5.contextLimits).toEqual({ contextTokens: 4096 });
    expect(changed).toHaveBeenCalled();
    retired.dispatch({ type: 'session.created', session_id: 'late', context_usage: { llm_position: 1000, llm_cache_len: 1 } });
    retired.dispatch({ type: 'response.unit.committed', unit_index: 1, metrics: { kv_cache_length: 2000 } });
    resolve({ contextTokens: 8192, maxSessionSec: 600 }); await tick();
    expect(ctx.o5.contextLimits).toEqual({ contextTokens: 4096, maxSessionSec: 600 });
    expect(ctx.o5.contextUsage?.reportedTokens).toBe(80);
    ctx.o5.ws.dispatch({ type: 'response.unit.committed', unit_index: 1, context_usage: { llm_position: 90 } });
    expect(ctx.o5.contextUsage).toMatchObject({ tokens: 90, reportedTokens: 90, initialTokens: 10 });
    retired.close();
  });

  it('keeps GPT-Live without MiniCPM-o 5.5 probing or invented caps', async () => {
    const ctx = await createCtx(false, 'gpt-live');
    ctx.o5.ws.dispatch({ type: 'session.started', session_id: 'live' });
    expect(ctx.o5.contextLimits).toEqual({});
    expect(ctx.o5.contextUsage).toBeUndefined();
    expect(probe).not.toHaveBeenCalled();
  });
});
