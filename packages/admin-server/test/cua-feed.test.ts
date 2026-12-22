/**
 * 桌宠「只操作电脑」asr 路线音频通道 /ws/cua（cua-feed.ts）：
 * - 连接 URL 的 ?locale=<界面语言> 解析后传给 gateway.openAudioSession（决定中文 / 英文指令模型提示词）；
 *   没有 locale 参数（或为空）时不带 options（第二个参数 undefined）；
 * - 每条连接开一路独立会话，连接关闭即关闭会话；上行 cua.text 转给 session.text。
 */
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { CUA_WS_PATH, type CuaAudioSession, type CuaAudioSessionOptions, type CuaEvent, type CuaGateway, type CuaStatusView } from '@cpmo/protocol';
import { createAdminServer, type AdminServer } from '../src/index';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(label: string, probe: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
    await sleep(10);
  }
}

interface RecordedSession {
  onEvent: (event: CuaEvent) => void;
  options: CuaAudioSessionOptions | undefined;
  texts: string[];
  closed: boolean;
}

/** 测试替身 CUA 网关：记下每次 openAudioSession 的 options 与 session 的调用。 */
class FakeCuaGateway implements CuaGateway {
  readonly sessions: RecordedSession[] = [];

  openAudioSession(onEvent: (event: CuaEvent) => void, options?: CuaAudioSessionOptions): CuaAudioSession {
    const record: RecordedSession = { onEvent, options, texts: [], closed: false };
    this.sessions.push(record);
    return {
      feed: () => {},
      text: (text) => {
        record.texts.push(text);
      },
      cancel: () => {},
      close: () => {
        record.closed = true;
      },
    };
  }

  status(): CuaStatusView {
    return { enabled: true, route: 'asr', helper: true, accessibility: true, llmConfigured: true, asrReady: true };
  }
}

const servers: AdminServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const server of servers.splice(0)) await server.close();
});

async function startHarness(): Promise<{ admin: AdminServer; gateway: FakeCuaGateway }> {
  const gateway = new FakeCuaGateway();
  const admin = await createAdminServer(0, { host: '127.0.0.1', cua: gateway });
  servers.push(admin);
  return { admin, gateway };
}

async function openCua(port: number, path = CUA_WS_PATH): Promise<WebSocket> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return socket;
}

describe('/ws/cua 音频通道', () => {
  it('URL 的 locale 查询参数传给 openAudioSession；不带或为空时传 undefined', async () => {
    const { admin, gateway } = await startHarness();

    const withLocale = await openCua(admin.port, `${CUA_WS_PATH}?locale=zh-CN`);
    await waitFor('第一路会话', () => gateway.sessions[0]);
    expect(gateway.sessions[0]?.options).toEqual({ locale: 'zh-CN' });
    withLocale.close();

    await openCua(admin.port, `${CUA_WS_PATH}?foo=1&locale=en`);
    await waitFor('第二路会话', () => gateway.sessions[1]);
    expect(gateway.sessions[1]?.options).toEqual({ locale: 'en' });

    await openCua(admin.port);
    await waitFor('第三路会话', () => gateway.sessions[2]);
    expect(gateway.sessions[2]?.options).toBeUndefined();

    await openCua(admin.port, `${CUA_WS_PATH}?locale=`);
    await waitFor('第四路会话', () => gateway.sessions[3]);
    expect(gateway.sessions[3]?.options).toBeUndefined();
  });

  it('上行 cua.text 转给会话；连接关闭即关闭会话', async () => {
    const { admin, gateway } = await startHarness();
    const socket = await openCua(admin.port, `${CUA_WS_PATH}?locale=ja`);
    await waitFor('会话建立', () => gateway.sessions[0]);
    socket.send(JSON.stringify({ type: 'cua.text', text: '打开微信' }));
    await waitFor('cua.text 转发', () => (gateway.sessions[0]?.texts.length === 1 ? true : undefined));
    expect(gateway.sessions[0]?.texts).toEqual(['打开微信']);
    socket.close();
    await waitFor('会话关闭', () => (gateway.sessions[0]?.closed === true ? true : undefined));
  });
});
