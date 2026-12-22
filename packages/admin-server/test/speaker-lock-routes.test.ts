/**
 * 声纹锁路由（/speaker-lock/status、POST /speaker-lock/model/download、DELETE /speaker-lock/model）与体检 speaker-lock 项：
 * - 路由：网关替身验形状与错误映射——未接 core → 503；自定义目录（网关抛错）→ 400 带中文原因；download 的 force 透传；
 * - 体检：mode=off / 插件停用 / 网关缺席时不出这一项；开着时生效 → ok，下载中 / 失败 / 未下载 / 自定义目录缺文件 / 体积不符 /
 *   引擎失败 → warn，入口都落到 /settings?ns=speakerLock&field=mode；中英文 key / status / href 一致。
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { SpeakerLockGateway, SpeakerLockModelInfo, SpeakerLockStatus } from '@cpmo/protocol';
import { createApiRouter } from '../src/routes';
import { runPrecheck, type HealthPrecheckItem } from '../src/routes-health';

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
});
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-spk-precheck-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

const MODEL: SpeakerLockModelInfo = {
  id: '3dspeaker_speech_campplus_sv_zh-cn_16k-common',
  label: '3D-Speaker CAM++',
  sizeBytes: 28_281_138,
  dim: 192,
  sampleRateHz: 16_000,
  language: 'zh-CN',
  path: '/data/models/speaker/3dspeaker_speech_campplus_sv_zh-cn_16k-common/model.onnx',
  modelsDir: '/data/models/speaker',
  customDir: false,
  state: 'missing',
  download: { phase: 'idle', receivedBytes: 0, totalBytes: 28_281_138 },
};

function status(partial: Partial<SpeakerLockStatus> = {}, model: Partial<SpeakerLockModelInfo> = {}): SpeakerLockStatus {
  const merged = { ...MODEL, ...model };
  return {
    enabled: true,
    mode: 'enforce',
    effective: false,
    unavailable: 'CAM++ 模型不存在',
    model: merged,
    modelPath: merged.path,
    modelInstalled: merged.state === 'installed',
    engine: { state: 'idle' },
    voiceprint: { enrolled: false, enrolledSec: 0, dim: 0, updatedAt: 0 },
    activeSessions: 0,
    autoDownload: true,
    ...partial,
  };
}

async function listen(speakerLock?: SpeakerLockGateway): Promise<string> {
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createApiRouter(speakerLock !== undefined ? { speakerLock } : {}));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
}

function fakeGateway(calls: string[], options: { custom?: boolean } = {}): SpeakerLockGateway {
  const custom = (): never => {
    throw new Error('模型目录是自定义的（/mine）：自定义目录里的模型文件由你自己管理');
  };
  return {
    status: () => status(),
    downloadModel: (opts) => {
      if (options.custom === true) custom();
      calls.push(`download:${opts?.force === true}`);
      return status({}, { state: 'downloading' });
    },
    deleteModel: async () => {
      if (options.custom === true) custom();
      calls.push('delete');
      return status();
    },
    enrollVoiceprint: async (_pcm16, durationSec) => {
      calls.push(`enroll:${durationSec}`);
      return status({ voiceprint: { enrolled: true, enrolledSec: durationSec, dim: 192, updatedAt: 1 } });
    },
    clearVoiceprint: () => {
      calls.push('clearVoiceprint');
      return status();
    },
  };
}

describe('/speaker-lock 路由', () => {
  it('status / download（force 透传）/ delete', async () => {
    const calls: string[] = [];
    const base = await listen(fakeGateway(calls));
    const got = await fetch(`${base}/speaker-lock/status`).then((res) => res.json() as Promise<{ code: number; data: SpeakerLockStatus }>);
    expect(got).toMatchObject({ code: 0, data: { mode: 'enforce', model: { label: '3D-Speaker CAM++', dim: 192 } } });
    const post = (body: unknown) => fetch(`${base}/speaker-lock/model/download`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const started = await post({}).then((res) => res.json() as Promise<{ data: SpeakerLockStatus }>);
    expect(started.data.model.state).toBe('downloading');
    expect((await post({ force: true })).status).toBe(200);
    expect((await fetch(`${base}/speaker-lock/model`, { method: 'DELETE' })).status).toBe(200);
    expect(calls).toEqual(['download:false', 'download:true', 'delete']);
  });

  it('voiceprint 录入（透传时长）/ 清除 / 缺参数 400 / 未接 core → 503', async () => {
    const calls: string[] = [];
    const base = await listen(fakeGateway(calls));
    // 只验路由透传 / 解码 / 错误码，用小样本即可（真实录音约 256KB base64，生产 app 的 json limit 为 20mb，见 constants.JSON_BODY_LIMIT）
    const pcm16 = Buffer.from(new Int16Array(1_000).buffer).toString('base64');
    const enroll = await fetch(`${base}/speaker-lock/voiceprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pcm16, durationSec: 4 }),
    });
    expect(enroll.status).toBe(200);
    expect(((await enroll.json()) as { data: SpeakerLockStatus }).data.voiceprint.enrolled).toBe(true);
    const bad = await fetch(`${base}/speaker-lock/voiceprint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ durationSec: 4 }),
    });
    expect(bad.status).toBe(400);
    expect((await fetch(`${base}/speaker-lock/voiceprint`, { method: 'DELETE' })).status).toBe(200);
    expect(calls).toEqual(['enroll:4', 'clearVoiceprint']);
    const none = await listen();
    expect(
      (await fetch(`${none}/speaker-lock/voiceprint`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pcm16, durationSec: 4 }) })).status,
    ).toBe(503);
    expect((await fetch(`${none}/speaker-lock/voiceprint`, { method: 'DELETE' })).status).toBe(503);
  });

  it('自定义目录 → 400 带中文原因；未接 core → 503', async () => {
    const base = await listen(fakeGateway([], { custom: true }));
    const bad = await fetch(`${base}/speaker-lock/model/download`, { method: 'POST' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { msg: string }).msg).toContain('自定义');
    const del = await fetch(`${base}/speaker-lock/model`, { method: 'DELETE' });
    expect(del.status).toBe(400);
    const none = await listen();
    expect((await fetch(`${none}/speaker-lock/status`)).status).toBe(503);
    expect((await fetch(`${none}/speaker-lock/model/download`, { method: 'POST' })).status).toBe(503);
    expect((await fetch(`${none}/speaker-lock/model`, { method: 'DELETE' })).status).toBe(503);
  });
});

function precheck(speakerLock: SpeakerLockGateway | undefined, lang: 'zh' | 'en' = 'zh'): HealthPrecheckItem[] {
  return runPrecheck({ env: {}, dbFile: path.join(tmp, 'h.db'), dataDir: tmp, ...(speakerLock !== undefined ? { speakerLock } : {}) }, lang);
}

const gw = (value: SpeakerLockStatus): SpeakerLockGateway => ({ status: () => value, downloadModel: () => value, deleteModel: async () => value, enrollVoiceprint: async () => value, clearVoiceprint: () => value });
const item = (items: HealthPrecheckItem[]): HealthPrecheckItem | undefined => items.find((entry) => entry.key === 'speaker-lock');

describe('体检 speaker-lock 项', () => {
  it('mode=off / 插件停用 / 网关缺席：不出这一项', () => {
    expect(item(precheck(undefined))).toBeUndefined();
    expect(item(precheck(gw(status({ mode: 'off', unavailable: '声纹锁模式为 off' }))))).toBeUndefined();
    expect(item(precheck(gw(status({ enabled: false }))))).toBeUndefined();
  });

  it('开着：生效 ok；各种没就绪 → warn（入口落到声纹锁配置面）', () => {
    const href = '/settings?ns=speakerLock&field=mode';
    const ok = item(precheck(gw(status({ effective: true, unavailable: undefined, mode: 'observe' }, { state: 'installed' }))));
    expect(ok).toMatchObject({ status: 'ok', label: '声纹锁', action: { href } });
    expect(ok?.detail).toContain('只观察');

    const cases: Array<[Partial<SpeakerLockStatus>, Partial<SpeakerLockModelInfo>, string]> = [
      [{}, { state: 'downloading', download: { phase: 'downloading', receivedBytes: 14_140_569, totalBytes: 28_281_138 } }, '下载中（50%）'],
      [{}, { state: 'failed', download: { phase: 'error', receivedBytes: 0, totalBytes: 28_281_138, error: '所有下载源都失败' } }, '下载失败：所有下载源都失败'],
      [{}, { state: 'missing' }, '未下载（约 27MB）'],
      [{}, { state: 'missing', customDir: true, path: '/mine/x/model.onnx' }, '/mine/x/model.onnx'],
      [{}, { state: 'sizeMismatch', fileBytes: 100 }, '100 ≠ 28281138'],
      [{ engine: { state: 'failed', detail: 'SHA256 不符' } }, { state: 'installed' }, 'SHA256 不符'],
    ];
    for (const [partial, model, expected] of cases) {
      const warn = item(precheck(gw(status(partial, model))));
      expect(warn?.status, expected).toBe('warn');
      expect(warn?.detail, expected).toContain(expected);
      expect(warn?.detail, expected).toContain('拦截');
      expect(warn?.action?.href, expected).toBe(href);
    }
  });

  it('中英文 key / status / href 一致', () => {
    const value = gw(status({}, { state: 'missing' }));
    const zh = item(precheck(value, 'zh'));
    const en = item(precheck(value, 'en'));
    expect(en).toMatchObject({ key: zh?.key, status: zh?.status, label: 'Speaker lock', action: { href: zh?.action?.href } });
    expect(en?.detail).toContain('Enforce');
  });
});
