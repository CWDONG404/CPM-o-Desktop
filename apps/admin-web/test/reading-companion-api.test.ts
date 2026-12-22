/**
 * 浏览器伴读的请求层与视图模型（纯函数 / 假 fetch，无 React）：
 * - api/readingCompanion：路径与方法（GET status、POST extension/export 带 reveal）；失败机器码 → 文案键；503 not_wired / 404 → 不可用；
 * - 前端镜像常量与 @cpmo/protocol 一致（导出目录名、配置面名）——前端不运行时依赖协议包，这里防漂移；
 * - 视图模型：状态 → 连接状态（未启用 / 等扩展 / 已连接 / 重连中 / 端口被占 / 监听失败 / 正在开启 / 不可用 / 读失败）、语义色、
 *   装扩展三步的显示条件、浏览器短名；轮询间隔（开着 3 s，关着 / 读失败不轮询）。
 */
import * as protocol from '@cpmo/protocol';
import type { ReadingCompanionStatus } from '@cpmo/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  READING_COMPANION_EXPORT_DIR,
  exportReadingCompanionExtension,
  fetchReadingCompanionStatus,
  isReadingCompanionUnavailable,
  readingCompanionErrorKeyOf,
} from '../src/api/readingCompanion';
import { ApiError } from '../src/api/http';
import { READING_COMPANION_NAMESPACE } from '../src/components/settings/capabilityHomes';
import { browserShortName, isPending, readingCompanionView, showInstallGuide, toneOf } from '../src/components/capabilities/readingCompanion/readingCompanionModel';
import { READING_COMPANION_POLL_MS, readingCompanionPollInterval, readingCompanionStatusKey } from '../src/hooks/useReadingCompanion';

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function stubFetch(reply: (call: Call) => { status: number; body: unknown }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://127.0.0.1:46399');
      const call = { method: init?.method ?? 'GET', path: url.pathname, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
      calls.push(call);
      const { status, body } = reply(call);
      return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    }),
  );
  return calls;
}

const ok = (data: unknown) => ({ status: 200, body: { code: 0, msg: 'ok', data } });
const fail = (status: number, msg: string) => ({ status, body: { code: status, msg, data: null } });

const STATUS: ReadingCompanionStatus = { enabled: true, listening: true, port: 18931, connected: false, recentlyAlive: false, tokenConfigured: true };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api/readingCompanion', () => {
  it('GET /api/v1/reading-companion/status；POST /api/v1/reading-companion/extension/export 带 reveal', async () => {
    const calls = stubFetch((call) => (call.path.endsWith('/status') ? ok(STATUS) : ok({ path: '/Users/me/Downloads/cpmo-reading-companion', port: 18931 })));
    await expect(fetchReadingCompanionStatus()).resolves.toEqual(STATUS);
    await expect(exportReadingCompanionExtension({ reveal: true })).resolves.toEqual({ path: '/Users/me/Downloads/cpmo-reading-companion', port: 18931 });
    await exportReadingCompanionExtension();
    expect(calls).toEqual([
      { method: 'GET', path: '/api/v1/reading-companion/status', body: undefined },
      { method: 'POST', path: '/api/v1/reading-companion/extension/export', body: { reveal: true } },
      { method: 'POST', path: '/api/v1/reading-companion/extension/export', body: {} },
    ]);
  });

  it('失败机器码 → 文案键（disabled / export_failed / not_wired）；不是机器码 → undefined；503 / 404 → 不可用', async () => {
    stubFetch((call) => (call.path.endsWith('/status') ? fail(503, 'reading_companion.not_wired') : fail(409, 'reading_companion.disabled')));
    const exportFailure = await exportReadingCompanionExtension({ reveal: true }).catch((error: unknown) => error);
    expect(exportFailure).toBeInstanceOf(ApiError);
    expect(readingCompanionErrorKeyOf(exportFailure)).toBe('disabled');
    expect(isReadingCompanionUnavailable(exportFailure)).toBe(false);
    const statusFailure = await fetchReadingCompanionStatus().catch((error: unknown) => error);
    expect(readingCompanionErrorKeyOf(statusFailure)).toBe('not_wired');
    expect(isReadingCompanionUnavailable(statusFailure)).toBe(true);
    expect(readingCompanionErrorKeyOf('reading_companion.export_failed')).toBe('export_failed');
    expect(readingCompanionErrorKeyOf(new Error('boom'))).toBeUndefined();
    expect(isReadingCompanionUnavailable(new ApiError('no route', 404, '/reading-companion/status'))).toBe(true);
    expect(isReadingCompanionUnavailable(new ApiError('boom', 500, '/reading-companion/status'))).toBe(false);
  });

  it('前端镜像常量与 @cpmo/protocol 一致', () => {
    expect(READING_COMPANION_EXPORT_DIR).toBe(protocol.READING_COMPANION_EXPORT_DIR);
    expect(READING_COMPANION_NAMESPACE).toBe(protocol.READING_COMPANION_NAMESPACE);
  });
});

describe('readingCompanionView', () => {
  const view = (patch: Partial<ReadingCompanionStatus>) => readingCompanionView({ status: { ...STATUS, ...patch } });

  it('按判定顺序落到各连接状态', () => {
    expect(view({ enabled: false, listening: false })).toEqual({ kind: 'off' });
    // 端口被占先于「在线」：监听失败时扩展不可能连着
    expect(view({ listening: false, listenError: 'port_in_use' })).toEqual({ kind: 'portInUse', port: 18931 });
    expect(view({ listening: false, listenError: 'listen_failed' })).toEqual({ kind: 'listenFailed', port: 18931 });
    expect(view({ connected: true, recentlyAlive: true, browser: 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36', extensionVersion: '0.2.0' })).toEqual({
      kind: 'connected',
      port: 18931,
      browser: 'Chrome',
      extensionVersion: '0.2.0',
    });
    expect(view({ connected: true })).toEqual({ kind: 'connected', port: 18931 });
    expect(view({ listening: false })).toEqual({ kind: 'starting', port: 18931 });
    expect(view({ recentlyAlive: true })).toEqual({ kind: 'reconnecting', port: 18931 });
    expect(view({})).toEqual({ kind: 'waiting', port: 18931 });
  });

  it('没取到：读失败分「不可用」（503 not_wired / 404）与「读不到」；还在取 → loading', () => {
    expect(readingCompanionView({ error: new ApiError('reading_companion.not_wired', 503, '/x') })).toEqual({ kind: 'unavailable' });
    expect(readingCompanionView({ error: new ApiError('boom', 500, '/x') })).toEqual({ kind: 'loadFailed', reason: 'boom' });
    expect(readingCompanionView({})).toEqual({ kind: 'loading' });
    // 有上一份数据时不因一次读失败把状态清掉
    expect(readingCompanionView({ status: STATUS, error: new Error('flaky') })).toEqual({ kind: 'waiting', port: 18931 });
  });

  it('语义色 / 呼吸点 / 装扩展三步', () => {
    expect(toneOf('connected')).toBe('ok');
    expect(['waiting', 'reconnecting', 'portInUse', 'starting'].map((kind) => toneOf(kind as 'waiting'))).toEqual(['warning', 'warning', 'warning', 'warning']);
    expect(toneOf('listenFailed')).toBe('critical');
    expect(toneOf('off')).toBe('muted');
    expect(isPending('waiting')).toBe(true);
    expect(isPending('connected')).toBe(false);
    expect(showInstallGuide('waiting')).toBe(true);
    expect(showInstallGuide('portInUse')).toBe(true);
    expect(showInstallGuide('connected')).toBe(false);
    expect(showInstallGuide('reconnecting')).toBe(false);
    expect(showInstallGuide('off')).toBe(false);
  });

  it('browserShortName：Chromium 系先认具体的；已是短名原样；太长的整串 UA 不上界面', () => {
    const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    expect(browserShortName(chrome)).toBe('Chrome');
    expect(browserShortName(`${chrome} Edg/131.0.0.0`)).toBe('Edge');
    expect(browserShortName(`${chrome} OPR/115.0.0.0`)).toBe('Opera');
    expect(browserShortName('Chrome 131')).toBe('Chrome 131');
    expect(browserShortName('Mozilla/5.0 (X11; Linux x86_64) SomethingUnknown/1.0 Gecko/20100101')).toBeUndefined();
    expect(browserShortName('  ')).toBeUndefined();
    expect(browserShortName(undefined)).toBeUndefined();
  });
});

describe('useReadingCompanion 轮询口径', () => {
  it('总开关开着且没读失败 → 3 s；关着 / 还没取到配置 / 读失败 → 不轮询；查询键带总开关', () => {
    expect(READING_COMPANION_POLL_MS).toBe(3_000);
    expect(readingCompanionPollInterval(true, 'success')).toBe(3_000);
    expect(readingCompanionPollInterval(true, 'pending')).toBe(3_000);
    expect(readingCompanionPollInterval(true, 'error')).toBe(false);
    expect(readingCompanionPollInterval(false, 'success')).toBe(false);
    expect(readingCompanionPollInterval(undefined, 'success')).toBe(false);
    expect(readingCompanionStatusKey(true)).toEqual(['reading-companion', 'status', true]);
    expect(readingCompanionStatusKey(undefined)).toEqual(['reading-companion', 'status', null]);
  });
});
