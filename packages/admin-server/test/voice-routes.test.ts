/**
 * 音色库路由（/voices*）与体检 × 选用的音色：
 * - 路由走真 core 音色库（临时库 + 临时目录，不碰用户数据）：列表 / 新增（去重）/ 改名 / 删除（正在使用 409、随包 400）/ 试听（audio/wav）；
 *   错误按 Accept-Language 出中文 / 英文；body 不合法 400；网关缺席 503。
 * - 体检：v4 选了音色时不再要求 ttsPromptAudioPath，摘要出音色名；选的音色不在了 → fail，落到 o5-adapter.voice。
 * 依赖 core 已构建（dist），与 e2e 同前提。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ConfigFieldDescriptor, ConfigGateway, ConfigNamespaceDescriptor, VoiceInfo, VoiceLibraryGateway } from '@cpmo/protocol';
import { createApp, createVoiceLibraryGateway, type App } from '@cpmo/core';
import * as configCenterPlugin from '@cpmo/core/dist/plugins/config-center';
import * as voiceLibraryPlugin from '@cpmo/core/dist/plugins/voice-library';
import { encodePcm16Wav } from '@cpmo/core/dist/plugins/o5-adapter/init-audio';
import { createApiRouter } from '../src/routes';
import { runPrecheck, type HealthPrecheckItem } from '../src/routes-health';

const BUILTIN = 'builtin:ref_minicpm_signature_fix.wav';
const WS = 'wss://api.ea.example/e/v4/v1/realtime';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-voice-routes-'));
const servers: http.Server[] = [];
const apps: App[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const app of apps.splice(0)) await app.stop();
});
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function tone(seconds: number, hz: number): Buffer {
  const samples = new Float32Array(16000 * seconds);
  for (let index = 0; index < samples.length; index += 1) samples[index] = 0.3 * Math.sin((2 * Math.PI * hz * index) / 16000);
  return encodePcm16Wav(samples, 16000);
}

/** 只装 config-center + voice-library 的真 core（临时库 / 临时目录 / 空插件目录，不碰用户数据）。 */
async function library(): Promise<{ ctx: App['ctx']; gateway: VoiceLibraryGateway }> {
  const dir = fs.mkdtempSync(path.join(tmp, 'lib-'));
  const root = path.join(dir, 'voices');
  const app = await createApp({
    dbPath: path.join(dir, 'harness.db'),
    workspacesRoot: path.join(dir, 'ws'),
    pluginsDir: path.join(dir, 'no-plugins'),
    configFile: path.join(dir, 'config.json'),
    pluginModules: [
      configCenterPlugin,
      { name: 'voice-library', inject: voiceLibraryPlugin.inject, apply: (ctx) => voiceLibraryPlugin.apply(ctx as never, { root }) } as never,
    ],
  });
  apps.push(app);
  return { ctx: app.ctx, gateway: createVoiceLibraryGateway(app.ctx.voiceLibrary)! };
}

async function listen(voices?: VoiceLibraryGateway): Promise<string> {
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  app.use('/api/v1', createApiRouter(voices !== undefined ? { voices } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

async function call(base: string, method: string, route: string, body?: unknown, lang = 'zh-CN') {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', 'Accept-Language': lang },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await response.json()) as { code: number; msg: string; data: unknown };
  return { status: response.status, ...json };
}

describe('/voices 路由', () => {
  it('网关缺席：503', async () => {
    const base = await listen();
    expect((await call(base, 'GET', '/voices')).status).toBe(503);
  });

  it('列表 → 新增 → 去重 → 改名 → 试听 → 删除（正在使用 409、随包 400）', async () => {
    const { ctx, gateway } = await library();
    const base = await listen(gateway);
    const listed = await call(base, 'GET', '/voices');
    expect((listed.data as VoiceInfo[]).map((voice) => voice.id)).toEqual([
      BUILTIN,
      'builtin:zh-female-bright.wav',
      'builtin:zh-female-calm.wav',
      'builtin:zh-male-young.wav',
      'builtin:zh-male-deep.wav',
      'builtin:en-female.wav',
      'builtin:en-male.wav',
    ]);
    expect((listed.data as VoiceInfo[])[0]!.preset).toMatchObject({ key: 'o5-signature', isDefault: true });
    const audio = tone(3, 200).toString('base64');
    const created = await call(base, 'POST', '/voices', { name: '男声', source: 'import', audio });
    expect(created.status).toBe(200);
    const voice = (created.data as { voice: VoiceInfo; duplicate: boolean }).voice;
    expect(created.data).toMatchObject({ duplicate: false, voice: { name: '男声', source: 'import', durationSec: 3 } });
    expect((await call(base, 'POST', '/voices', { name: '再来', source: 'record', audio })).data).toMatchObject({ duplicate: true, voice: { id: voice.id } });
    expect((await call(base, 'PATCH', `/voices/${voice.id}`, { name: '低沉男声' })).data).toMatchObject({ name: '低沉男声' });
    const wav = await fetch(`${base}/voices/${voice.id}/audio`);
    expect(wav.headers.get('content-type')).toBe('audio/wav');
    expect(Buffer.from(await wav.arrayBuffer()).equals(tone(3, 200))).toBe(true);
    const builtinWav = await fetch(`${base}/voices/${encodeURIComponent(BUILTIN)}/audio`);
    expect(builtinWav.status).toBe(200);
    ctx.configCenter.set('o5-adapter', 'voice', voice.id);
    const inUse = await call(base, 'DELETE', `/voices/${voice.id}`);
    expect(inUse).toMatchObject({ status: 409, code: 409 });
    expect(inUse.msg).toContain('正在使用');
    expect((await call(base, 'DELETE', `/voices/${encodeURIComponent(BUILTIN)}`)).status).toBe(400);
    ctx.configCenter.set('o5-adapter', 'voice', '');
    expect((await call(base, 'DELETE', `/voices/${voice.id}`)).data).toEqual({ id: voice.id });
    expect((await call(base, 'GET', `/voices/${voice.id}/audio`)).status).toBe(404);
  });

  it('原文件上传：m4a 由服务端转换（afconvert / ffmpeg）；/voices/check 只预检不存；乱码文件 400', async () => {
    const { gateway } = await library();
    const base = await listen(gateway);
    const dir = fs.mkdtempSync(path.join(tmp, 'm4a-'));
    fs.writeFileSync(path.join(dir, 'a.wav'), tone(3, 230));
    const { execFileSync } = await import('node:child_process');
    if (fs.existsSync('/usr/bin/afconvert')) execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', path.join(dir, 'a.wav'), path.join(dir, 'a.m4a')]);
    else execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-y', '-i', path.join(dir, 'a.wav'), path.join(dir, 'a.m4a')]);
    const audio = fs.readFileSync(path.join(dir, 'a.m4a')).toString('base64');
    const checked = await call(base, 'POST', '/voices/check', { audio, filename: 'a.m4a' });
    expect(checked.status).toBe(200);
    expect((checked.data as { durationSec: number }).durationSec).toBeGreaterThan(2.5);
    expect(((await call(base, 'GET', '/voices')).data as VoiceInfo[]).filter((voice) => !voice.builtin)).toEqual([]);
    const created = await call(base, 'POST', '/voices', { name: '导入的 m4a', source: 'import', audio, filename: 'a.m4a' });
    expect(created).toMatchObject({ status: 200, data: { duplicate: false, voice: { name: '导入的 m4a', source: 'import' } } });
    const bad = await call(base, 'POST', '/voices/check', { audio: Buffer.from('not audio at all').toString('base64'), filename: 'x.mp3' }, 'en');
    expect(bad.status).toBe(400);
    expect(bad.msg).toMatch(/could not be read/);
  });

  it('拒绝原因：中文 / 英文按 Accept-Language；body 不合法 400', async () => {
    const { gateway } = await library();
    const base = await listen(gateway);
    const silent = encodePcm16Wav(new Float32Array(16000 * 3), 16000).toString('base64');
    const zh = await call(base, 'POST', '/voices', { name: 'A', source: 'record', audio: silent });
    expect(zh.status).toBe(400);
    expect(zh.msg).toContain('几乎没有声音');
    const en = await call(base, 'POST', '/voices', { name: 'A', source: 'record', audio: silent }, 'en-US');
    expect(en.msg).toMatch(/almost silent/);
    const short = await call(base, 'POST', '/voices', { name: 'A', source: 'import', audio: tone(0.5, 200).toString('base64') }, 'en');
    expect(short.msg).toMatch(/only 0\.5 s long/);
    expect((await call(base, 'POST', '/voices', { name: '', source: 'import', audio: silent })).msg).toContain('名字');
    expect((await call(base, 'POST', '/voices', { name: 'A', source: 'builtin', audio: silent })).status).toBe(400);
    expect((await call(base, 'PATCH', '/voices/v_0123456789abcdef', { name: 'x' })).status).toBe(404);
  });
});

function configGateway(values: Record<string, unknown>): ConfigGateway {
  const fields: ConfigFieldDescriptor[] = Object.entries(values).map(([key, value]) => ({
    key,
    kind: typeof value === 'boolean' ? 'boolean' : 'string',
    defaultValue: value,
    value,
    uiHint: { label: key, tier: 'common' },
  }));
  const all: ConfigNamespaceDescriptor[] = [{ namespace: 'o5-adapter', label: 'o5-adapter', version: 1, fields }];
  return { describeAll: () => all, describe: (namespace: string) => all.find((entry) => entry.namespace === namespace) } as unknown as ConfigGateway;
}

function o5Item(values: Record<string, unknown>, voices?: VoiceLibraryGateway, lang: 'zh' | 'en' = 'zh'): HealthPrecheckItem {
  const items = runPrecheck(
    {
      config: configGateway({ backendWsUrl: WS, dialect: 'semantic-v4', generateAudio: true, systemRefAudioPath: '', ttsPromptAudioPath: '', voice: '', ...values }),
      env: {},
      dbFile: path.join(tmp, 'harness.db'),
      dataDir: tmp,
      ...(voices !== undefined ? { voices } : {}),
    },
    lang,
  );
  return items.find((entry) => entry.key === 'o5-adapter')!;
}

describe('体检 × 选用的音色', () => {
  it('选了库里的音色：不再要求 TTS Prompt 音频，摘要出音色名；sysalign 两处只列一次', async () => {
    const { gateway } = await library();
    const voice = (await gateway.create({ name: '男声', source: 'import', audio: tone(3, 220).toString('base64') })).voice;
    expect(o5Item({}).status).toBe('fail');
    const item = o5Item({ voice: voice.id }, gateway);
    expect(item.status).toBe('ok');
    expect(item.detail).toBe(`端点 ${WS}（方言 semantic-v4）；参考音频 音色「男声」（3.0 秒）`);
    expect(o5Item({ voice: voice.id, systemRefAudioPath: BUILTIN, ttsPromptAudioPath: BUILTIN }, gateway).detail).toBe(
      `端点 ${WS}（方言 semantic-v4）；参考音频 音色「男声」（3.0 秒）`,
    );
  });

  it('选了随包默认音色：ok；选的音色不在了 → fail，落到 o5-adapter.voice（中英一致）', async () => {
    const { gateway } = await library();
    expect(o5Item({ voice: BUILTIN }, gateway).detail).toContain('音色「默认 · 温柔女声」（6.0 秒）');
    const missing = o5Item({ voice: 'v_0123456789abcdef' }, gateway);
    expect(missing.status).toBe('fail');
    expect(missing.detail).toContain('不在音色库里');
    expect(missing.action?.href).toBe('/settings?ns=o5-adapter&field=voice');
    const en = o5Item({ voice: 'v_0123456789abcdef' }, gateway, 'en');
    expect(en.status).toBe('fail');
    expect(en.detail).toMatch(/no longer in the voice library/);
  });
});
