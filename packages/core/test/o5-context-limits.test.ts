import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { o5ContextUsageSchema, responseUnitCommittedEventSchema } from '@cpmo/protocol';
import { CONTEXT_INFO_MAX_BYTES, CONTEXT_INFO_TIMEOUT_MS, createdContextLimits, fetchContextLimits,
  infoContextLimits } from '../src/plugins/o5-adapter/context-limits';
import { createWireCodec } from '../src/plugins/o5-adapter/wire-dialect';

describe('MiniCPM-o 5.5 context limits and wire sidecar', () => {
  it('takes the minimum positive cache across mixed models and stricter allocated worker metadata', () => {
    expect(infoContextLimits({ models: [
      { model: { llm_cache_len: 32768, max_session_sec: 900 } },
      { model: { llm_static_cache: 8192, session_defaults: { max_session_sec: 600 } } },
      { model: { llm_cache_len: 0 } },
    ] })).toEqual({ contextTokens: 8192, maxSessionSec: 600 });
    expect(createdContextLimits({ context_usage: { llm_cache_len: 32768 },
      model: { llm_static_cache: { llm_cache_len: 4096, max_session_sec: 300 }, llm_cache_len: 8192 } }))
      .toEqual({ contextTokens: 4096, maxSessionSec: 300 });
    expect(infoContextLimits({ endpoint: '128k-300step', models: [{ model: { profile_id: '128k',
      llm_cache_len: '32768', llm_static_cache: true, max_session_sec: -1 } }] })).toEqual({});
  });

  it('reads live bridge model.max_session_seconds alongside the existing explicit sec spelling', async () => {
    const model = { llm_static_cache: 32768, max_session_seconds: 3600 };
    const info = { models: [{ model, workers: 2, available: 1 }] };
    expect(infoContextLimits(info)).toEqual({ contextTokens: 32768, maxSessionSec: 3600 });
    expect(createdContextLimits({ model })).toEqual({ contextTokens: 32768, maxSessionSec: 3600 });
    const get = vi.fn(async (url: string) => ({ status: 200, body: JSON.stringify(info), url }));
    expect(await fetchContextLimits({ backendWsUrl: 'wss://o5.invalid/e/bridge/v1/realtime', dialect: 'semantic-v5',
      headers: {}, tlsInsecureSkipVerify: false }, get)).toEqual({ contextTokens: 32768, maxSessionSec: 3600 });
    expect(infoContextLimits({ models: [{ model }, { model: { max_session_sec: 1800 } }] }).maxSessionSec).toBe(1800);
  });

  it.each(['max_session_sec', 'max_session_seconds'])('validates explicit %s at each supported metadata level', (key) => {
    for (const raw of [{ [key]: 900 }, { model: { [key]: 900 } }, { model: { llm_static_cache: { [key]: 900 } } },
      { model: { session_defaults: { [key]: 900 } } }]) expect(createdContextLimits(raw).maxSessionSec).toBe(900);
    for (const invalid of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '3600']) {
      expect(createdContextLimits({ model: { [key]: invalid } })).toEqual({});
    }
  });

  it('uses existing URL derivation, auth/TLS options and tight HTTP bounds', async () => {
    const get = vi.fn(async (url: string) => ({ status: 200, body: '{"llm_cache_len":4096}', url }));
    const options = { backendWsUrl: 'wss://o5.invalid/e/model/v1/realtime?mode=video', dialect: 'semantic-v5',
      headers: { Authorization: 'Bearer test-token' }, tlsInsecureSkipVerify: true };
    expect(await fetchContextLimits(options, get)).toEqual({ contextTokens: 4096 });
    expect(get).toHaveBeenCalledWith('https://o5.invalid/e/model/v1/info', {
      headers: options.headers, tlsInsecureSkipVerify: true, timeoutMs: CONTEXT_INFO_TIMEOUT_MS, maxBytes: CONTEXT_INFO_MAX_BYTES,
    });
    await fetchContextLimits({ ...options, backendWsUrl: 'ws://o5.invalid/expose/job/ws', dialect: 'semantic-v5' }, get);
    expect(get.mock.calls[1]?.[0]).toBe('http://o5.invalid/expose/job/v1/info');
  });

  it('keeps absent, invalid, failed and GPT-Live info best-effort and unguessed', async () => {
    const options = { backendWsUrl: 'ws://o5.invalid/ws', dialect: 'semantic-v5', headers: {}, tlsInsecureSkipVerify: false };
    const get = vi.fn();
    for (const response of [{ status: 404, body: '{}' }, { status: 200, body: 'invalid' },
      { status: 200, body: '{"model":"128k"}' }]) {
      get.mockResolvedValueOnce(response);
      expect(await fetchContextLimits(options, get)).toEqual({});
    }
    get.mockRejectedValueOnce(new Error('timeout'));
    expect(await fetchContextLimits(options, get)).toEqual({});
    get.mockClear();
    expect(await fetchContextLimits({ ...options, dialect: 'gpt-live' }, get)).toEqual({});
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['semantic-v5', 'semantic-v5'] as const)('preserves optional created/committed telemetry in %s without new events', (dialect) => {
    const codec = createWireCodec(dialect);
    const context_usage = { llm_position: 0, llm_cache_len: 8192 };
    const raw = { type: 'session.created', session_id: 'assigned-worker', context_usage, model: { llm_static_cache: 4096 } };
    expect(codec.decode(raw)).toMatchObject({ events: [], lifecycle: { type: 'session.created', raw } });
    const committed = { type: 'response.unit.committed' as const, unit_index: 0, context_usage, metrics: { kv_cache_length: 10 } };
    expect(codec.decode(committed).events[0]).toMatchObject(committed);
    expect(responseUnitCommittedEventSchema.parse(committed)).toEqual(committed);
    expect(responseUnitCommittedEventSchema.parse({ type: 'response.unit.committed' })).toEqual({ type: 'response.unit.committed' });
  });

  it('rejects unsafe telemetry schema numbers, accepts zero position and positive width', () => {
    expect(o5ContextUsageSchema.safeParse({ llm_position: 0, llm_cache_len: 1 }).success).toBe(true);
    for (const invalid of [-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '100']) {
      expect(o5ContextUsageSchema.safeParse({ llm_position: invalid }).success).toBe(false);
      expect(o5ContextUsageSchema.safeParse({ llm_cache_len: invalid }).success).toBe(false);
    }
    expect(o5ContextUsageSchema.safeParse({ llm_cache_len: 0 }).success).toBe(false);
    expect(o5ContextUsageSchema.safeParse({ llm_position: 2, llm_cache_len: 1 }).success).toBe(false);
    expect(o5ContextUsageSchema.safeParse({ llm_position: 1, llm_cache_len: 1 }).success).toBe(true);
  });
});

// MiniCPM-o 5.5 网关的渠道池按渠道回答 /v1/info（判据与建连一致）：不带 Key = 通用渠道、探渠道池一律 404
describe('/v1/info 探测的鉴权头（缺省 boundedGet 对本机 http 桩真实发请求）', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('配了 Token 时带 Authorization: Bearer，没 Token 时不带', async () => {
    const seen: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"llm_cache_len":4096}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const options = { backendWsUrl: `ws://127.0.0.1:${port}/e/pool/v1/realtime`, dialect: 'semantic-v5', tlsInsecureSkipVerify: false };

    expect(await fetchContextLimits({ ...options, headers: { Authorization: 'Bearer demo_channel_key' } })).toEqual({ contextTokens: 4096 });
    expect(await fetchContextLimits({ ...options, headers: {} })).toEqual({ contextTokens: 4096 });
    expect(seen).toEqual(['Bearer demo_channel_key', undefined]);
  });
});
