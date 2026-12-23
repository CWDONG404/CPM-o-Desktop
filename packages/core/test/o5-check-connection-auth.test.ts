/**
 * o5-adapter「测试连接」（gateway.check → o5ConfigSpec.checkConnection）的鉴权头：
 * 起一个本地 ws 服务端，只放行 `Authorization: Bearer <期望值>` 的升级请求（其余 401），验证握手带上的 Token 按
 * secretOf 口径解析——草稿明文 > 配置中心 > 环境变量 O5_BACKEND_TOKEN；都没有就不带头、被拒且提示鉴权。
 * 回归：早先 checkConnection 只调 buildAuthHeaders()（只认环境变量），带 Bearer 的网关（如 /v1/live/sessions 兼容网关）
 * 在设置里填了 Token 点「测试连接」也 401。
 *
 * 另：自签证书的 wss 端点——本机现生成一张自签证书起 wss 桩（不进仓库；没有 openssl 时跳过），
 * 证书校验没通过时提示指到「跳过 TLS 证书校验」在哪勾（10-13 用户实测：旧提示只说「高级设置」，找不到）；
 * 草稿里勾上（编辑器里的值）即握手成功。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { WebSocketServer } from 'ws';
import type { ConfigGateway } from '@cpmo/protocol';
import { ENV_O5_BACKEND_TOKEN, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { createConfigGateway } from '../src/services/configurable';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as o5AdapterPlugin from '../src/plugins/o5-adapter';

interface AuthServer {
  url: string;
  /** 每次升级请求带的 Authorization 头（没有为 undefined）。 */
  seen: Array<string | undefined>;
  /** 握手成功后收到的上行帧（测试连接只握手：应当一条都没有）。 */
  messages: string[];
  /** 放行的 Token（Bearer 后面那段）。 */
  expect: (token: string) => void;
  close: () => Promise<void>;
}

async function startAuthServer(): Promise<AuthServer> {
  let expected = '';
  const seen: Array<string | undefined> = [];
  const wss = new WebSocketServer({
    port: 0,
    verifyClient: (info, done) => {
      const header = info.req.headers.authorization;
      seen.push(header);
      const ok = expected !== '' && header === `Bearer ${expected}`;
      done(ok, ok ? undefined : 401, ok ? undefined : 'Unauthorized');
    },
  });
  const messages: string[] = [];
  wss.on('connection', (ws) => ws.on('message', (data) => messages.push(String(data))));
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  const { port } = wss.address() as { port: number };
  return {
    url: `ws://127.0.0.1:${port}/v1/live/sessions`,
    seen,
    messages,
    expect: (token) => {
      expected = token;
    },
    close: () => new Promise<void>((resolve) => wss.close(() => resolve())),
  };
}

const contexts: Context[] = [];
const servers: AuthServer[] = [];
let savedEnv: string | undefined;

beforeEach(() => {
  savedEnv = process.env[ENV_O5_BACKEND_TOKEN];
  delete process.env[ENV_O5_BACKEND_TOKEN];
});

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const server of servers.splice(0)) await server.close();
  if (savedEnv === undefined) delete process.env[ENV_O5_BACKEND_TOKEN];
  else process.env[ENV_O5_BACKEND_TOKEN] = savedEnv;
});

async function boot(): Promise<{ gateway: ConfigGateway; server: AuthServer }> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(o5AdapterPlugin);
  await ctx.start();
  contexts.push(ctx);
  const server = await startAuthServer();
  servers.push(server);
  return { gateway: createConfigGateway(ctx.configRegistry, ctx.configCenter), server };
}

describe('o5-adapter 测试连接的鉴权头', () => {
  it('草稿里带 backendToken：握手带 Bearer <草稿值>，检测通过', async () => {
    const { gateway, server } = await boot();
    server.expect('draft-token-0123456789');
    const result = await gateway.check('o5-adapter', { backendWsUrl: server.url, backendToken: 'draft-token-0123456789' });
    expect(result.ok, result.detail).toBe(true);
    expect(result.detail).toContain('WS 握手成功');
    expect(server.seen).toEqual(['Bearer draft-token-0123456789']);
  });

  it('草稿没带 Token：用配置中心里存的；草稿带了则草稿优先', async () => {
    const { gateway, server } = await boot();
    gateway.update('o5-adapter', { backendToken: 'stored-token-0123456789' });
    server.expect('stored-token-0123456789');
    const stored = await gateway.check('o5-adapter', { backendWsUrl: server.url });
    expect(stored.ok, stored.detail).toBe(true);
    server.expect('draft-token-0123456789');
    const draft = await gateway.check('o5-adapter', { backendWsUrl: server.url, backendToken: 'draft-token-0123456789' });
    expect(draft.ok, draft.detail).toBe(true);
    expect(server.seen).toEqual(['Bearer stored-token-0123456789', 'Bearer draft-token-0123456789']);
  });

  it('配置里都没有：回退环境变量 O5_BACKEND_TOKEN；连环境变量也没有 → 不带头、401 并提示鉴权', async () => {
    const { gateway, server } = await boot();
    server.expect('env-token-0123456789');
    const missing = await gateway.check('o5-adapter', { backendWsUrl: server.url });
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain('401');
    expect(missing.detail).toContain('鉴权被拒');
    process.env[ENV_O5_BACKEND_TOKEN] = 'env-token-0123456789';
    const fromEnv = await gateway.check('o5-adapter', { backendWsUrl: server.url });
    expect(fromEnv.ok, fromEnv.detail).toBe(true);
    expect(server.seen).toEqual([undefined, 'Bearer env-token-0123456789']);
  });

  it('gpt-live：只握手不发 session.start（不开会话、不计费）；没 Token 直接拦下不连；401 明确提示 Token 无效或没有模型权限', async () => {
    const { gateway, server } = await boot();
    const noToken = await gateway.check('o5-adapter', { backendWsUrl: server.url, dialect: 'gpt-live' });
    expect(noToken.ok).toBe(false);
    expect(noToken.detail).toContain('GPT-Live 需要 Token');
    expect(server.seen).toEqual([]);
    server.expect('sk-live-0123456789');
    const wrong = await gateway.check('o5-adapter', { backendWsUrl: server.url, dialect: 'gpt-live', backendToken: 'sk-wrong-0123456789' });
    expect(wrong.ok).toBe(false);
    expect(wrong.detail).toContain('401');
    expect(wrong.detail).toContain('Token 无效或没有 gpt-live-1 权限');
    const okResult = await gateway.check('o5-adapter', {
      backendWsUrl: server.url,
      dialect: 'gpt-live',
      liveModel: 'gpt-live-2',
      backendToken: 'sk-live-0123456789',
    });
    expect(okResult.ok, okResult.detail).toBe(true);
    expect(okResult.detail).toContain('GPT-Live，模型 gpt-live-2');
    expect(okResult.detail).toContain('未发 session.start');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(server.messages).toEqual([]);
  });
});

/** 本机现生成的自签证书（CN=127.0.0.1，1 天有效，用完即删目录）；openssl 不可用时返回 undefined（用例跳过）。 */
function makeSelfSignedCert(): { key: string; cert: string } | undefined {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-o5-tls-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1'], {
      stdio: 'ignore',
    });
    return { key: fs.readFileSync(keyPath, 'utf8'), cert: fs.readFileSync(certPath, 'utf8') };
  } catch {
    return undefined;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const selfSigned = makeSelfSignedCert();

describe.skipIf(selfSigned === undefined)('o5-adapter 测试连接：自签证书的 wss 端点', () => {
  it('证书校验没通过 → 原因原文 + 指到端点编辑器 / 分区「高级设置」里的「跳过 TLS 证书校验」；草稿里勾上即握手成功', async () => {
    const { gateway } = await boot();
    const server = https.createServer({ key: selfSigned!.key, cert: selfSigned!.cert });
    const wss = new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const url = `wss://127.0.0.1:${port}/e/demo/v1/realtime?mode=audio`;
      const rejected = await gateway.check('o5-adapter', { backendWsUrl: url, dialect: 'semantic-v5' });
      expect(rejected.ok).toBe(false);
      // 原因原文随 Node 版本略有不同（新版在后面补一句 --use-system-ca），提示一律收在末尾括号里
      expect(rejected.detail).toMatch(/^连接失败：self-signed certificate/);
      expect(rejected.detail.endsWith(
        '（这是自签证书：在「设置 › 模型与端点 › 前台语音模型」编辑这条端点，' +
          '勾选「跳过 TLS 证书校验」后「保存并使用」，或打开分区「高级设置」里的同名开关；' +
          '不想跳过校验就在启动时配 NODE_EXTRA_CA_CERTS=<CA 证书路径>）',
      ), rejected.detail).toBe(true);
      const skipped = await gateway.check('o5-adapter', { backendWsUrl: url, dialect: 'semantic-v5', tlsInsecureSkipVerify: true });
      expect(skipped.ok, skipped.detail).toBe(true);
      expect(skipped.detail).toContain('WS 握手成功');
    } finally {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
