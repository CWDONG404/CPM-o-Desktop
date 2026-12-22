/**
 * 语音转写默认开启（2026-10）：
 * - 老库迁移 migrateAsrDefaultOn：从没改过的 false 种子（v1，本机方式）→ true（v2，旧值补进历史）；用户关过的不动；
 *   配置文件写了的以文件为准；外部方式不替用户打开；幂等（再跑 / 重启都不动，用户之后关掉也保持关）；
 * - 自动下载（假下载源，绝不碰外网）：启动后后台下载、下完自动装配；关着 / 外部方式不下；改设置打开立刻下；
 *   用户手动删掉的本次运行不再自动下回来；失败给原因、冷却期内会话开始不重试；有会话时限速；不阻塞插件装载。
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { migrateAsrDefaultOn } from '../src/plugins/asr/spec';
import { AsrTestBed, FAKE_SENSEVOICE_URLS, FAKE_STREAMING_URLS, autoDownloadOptions, fakeEngine, fakeModelSource, sleep, waitFor } from './fixtures/asr-harness';

const bed = new AsrTestBed();

afterEach(async () => {
  await bed.cleanup();
  vi.restoreAllMocks();
});

const enabledHistory = (ctx: Awaited<ReturnType<AsrTestBed['create']>>) =>
  ctx.configCenter
    .history('asr')
    .filter((entry) => entry.key === 'enabled')
    .map((entry) => [entry.version, entry.value]);

describe('asr / 默认开启的老库迁移', () => {
  it('新库：按新默认种下 enabled=true（v1），迁移不动它', async () => {
    const ctx = await bed.create({ localEngine: fakeEngine() });
    expect(ctx.asr.enabled).toBe(true);
    expect(ctx.configCenter.dbVersion('asr', 'enabled')).toBe(1);
    expect(enabledHistory(ctx)).toEqual([]);
  });

  it('从没改过的种子行（v1 false，本机方式）→ true（v2），旧值补进历史、打一行日志', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await bed.create({ localEngine: fakeEngine(), seedRows: [{ key: 'enabled', value: false, version: 1 }] });
    expect(ctx.asr.enabled).toBe(true);
    expect(ctx.configCenter.dbVersion('asr', 'enabled')).toBe(2);
    expect(enabledHistory(ctx)).toEqual([
      [2, true],
      [1, false],
    ]);
    expect(info.mock.calls.some(([message]) => String(message).includes('asr.enabled') && String(message).includes('1 → 2'))).toBe(true);
  });

  it('用户在设置页关过的（v3 false）保持关，不动历史', async () => {
    const ctx = await bed.create({ localEngine: fakeEngine(), seedRows: [{ key: 'enabled', value: false, version: 3 }] });
    expect(ctx.asr.enabled).toBe(false);
    expect(ctx.configCenter.dbVersion('asr', 'enabled')).toBe(3);
    expect(enabledHistory(ctx)).toEqual([]);
  });

  it('配置文件写了 enabled=false：以文件为准，库里的种子行原样不动', async () => {
    const dir = bed.tempDir('cpm-asr-cfg-');
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ asr: { enabled: false } }));
    const ctx = await bed.create({ localEngine: fakeEngine(), configFile: file, seedRows: [{ key: 'enabled', value: false, version: 1 }] });
    expect(ctx.asr.enabled).toBe(false);
    expect(ctx.configCenter.getDb('asr', 'enabled')).toBe(false);
    expect(ctx.configCenter.dbVersion('asr', 'enabled')).toBe(1);
    expect(enabledHistory(ctx)).toEqual([]);
  });

  it('外部方式（用户配的 provider=remote）不替用户打开：打开等于开始把音频发给外部服务', async () => {
    const ctx = await bed.create({
      localEngine: fakeEngine(),
      seedRows: [
        { key: 'enabled', value: false, version: 1 },
        { key: 'provider', value: 'remote', version: 2 },
      ],
    });
    expect(ctx.asr.enabled).toBe(false);
    expect(ctx.asr.config.provider).toBe('remote');
    expect(ctx.configCenter.dbVersion('asr', 'enabled')).toBe(1);
  });

  it('旧库三档协议种子（没配外部服务）+ false 种子：先回到本机方式，再按新默认打开', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const ctx = await bed.create({
      localEngine: fakeEngine(),
      seedRows: [
        { key: 'enabled', value: false, version: 1 },
        { key: 'provider', value: 'openai-compatible', version: 1 },
      ],
    });
    expect(ctx.asr.config.provider).toBe('local');
    expect(ctx.asr.enabled).toBe(true);
  });

  it('只有旧协议种子、没有 enabled 行：新种下的 true 不算「外部服务配过」，provider 回到 local', async () => {
    const ctx = await bed.create({ localEngine: fakeEngine(), seedRows: [{ key: 'provider', value: 'dashscope', version: 1 }] });
    expect(ctx.asr.config.provider).toBe('local');
    expect(ctx.asr.config.remoteProvider).toBe('openai-compatible');
  });

  it('幂等：再跑不动；同一个库重启不动；用户之后关掉、再重启保持关', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const dbPath = path.join(bed.tempDir('cpm-asr-db-'), 'harness.db');
    const first = await bed.create({ localEngine: fakeEngine(), dbPath, seedRows: [{ key: 'enabled', value: false, version: 1 }] });
    expect(first.configCenter.dbVersion('asr', 'enabled')).toBe(2);
    expect(migrateAsrDefaultOn(first.configCenter, () => undefined)).toBe(false);
    expect(enabledHistory(first)).toHaveLength(2);
    await bed.stop(first);

    const second = await bed.create({ localEngine: fakeEngine(), dbPath });
    expect(second.asr.enabled).toBe(true);
    expect(second.configCenter.dbVersion('asr', 'enabled')).toBe(2);
    expect(enabledHistory(second)).toHaveLength(2);
    second.configCenter.set('asr', 'enabled', false); // 用户在设置页关掉（v3）
    await bed.stop(second);

    const third = await bed.create({ localEngine: fakeEngine(), dbPath });
    expect(third.asr.enabled).toBe(false);
    expect(third.configCenter.dbVersion('asr', 'enabled')).toBe(3);
  });
});

describe('asr / 本机模型自动下载（假下载源）', () => {
  it('启动后后台下载：插件装载不等下载，下完自动装配引擎；没有会话时不限速', async () => {
    const source = fakeModelSource();
    const engine = fakeEngine();
    const ctx = await bed.create({ localEngine: engine, ...autoDownloadOptions(source, { autoDownloadDelayMs: 30 }) });
    expect(source.calls).toEqual([]); // 装载完成时还没开始（延迟启动，不跟启动抢 I/O）
    expect(ctx.asr.status().autoDownload).toBe(true);
    expect(engine.reasons.at(-1)).toMatch(/未下载.*自动下载/);
    await waitFor(() => ctx.asr.status().models[0]?.installed === true && ctx.asr.status().streaming.model.installed);
    // 离线模型与流式模型（边说边出字默认开）都自动下载
    expect([...source.calls].sort()).toEqual([...FAKE_SENSEVOICE_URLS, ...FAKE_STREAMING_URLS].sort());
    await waitFor(() => engine.targets.at(-1)?.modelId === 'sensevoice-small');
    expect(ctx.asr.status().models[0]?.download.limitBytesPerSecond).toBeUndefined();
  });

  it('关着不下；用户在设置页打开 → 立刻下（改设置不受冷却限制）', async () => {
    const source = fakeModelSource();
    const ctx = await bed.create({ localEngine: fakeEngine(), seedRows: [{ key: 'enabled', value: false, version: 3 }], ...autoDownloadOptions(source) });
    await sleep(40);
    expect(source.calls).toEqual([]);
    ctx.configCenter.set('asr', 'enabled', true);
    await waitFor(() => ctx.asr.status().models[0]?.installed === true);
  });

  it('外部方式不下（回退本机也绝不触发下载）；进程级关掉也不下', async () => {
    const remoteSource = fakeModelSource();
    await bed.create({ localEngine: fakeEngine(), seedRows: [{ key: 'provider', value: 'remote', version: 2 }], ...autoDownloadOptions(remoteSource) });
    const offSource = fakeModelSource();
    const off = await bed.create({ localEngine: fakeEngine(), ...autoDownloadOptions(offSource, { autoDownload: false }) });
    off.asr.noteSessionActive('sess-off');
    await sleep(40);
    expect(remoteSource.calls).toEqual([]);
    expect(offSource.calls).toEqual([]);
    expect(off.asr.status().autoDownload).toBe(false);
  });

  it('用户手动删掉的模型：本次运行里会话开始也不自动下回来；手动点下载照常', async () => {
    const source = fakeModelSource();
    const ctx = await bed.create({ localEngine: fakeEngine(), ...autoDownloadOptions(source, { autoDownloadCooldownMs: 0 }) });
    await waitFor(() => ctx.asr.status().models[0]?.installed === true && ctx.asr.status().streaming.model.installed);
    await ctx.asr.deleteModel('sensevoice-small');
    ctx.asr.noteSessionActive('sess-1');
    await sleep(40);
    expect(source.calls).toHaveLength(4);
    expect(ctx.asr.status().models[0]?.installed).toBe(false);
    ctx.asr.downloadModel('sensevoice-small');
    await waitFor(() => ctx.asr.status().models[0]?.installed === true);
    expect(source.calls).toHaveLength(6);
  });

  it('下载失败：状态带中文原因（界面给重试）；冷却期内会话开始不重试，过了冷却期才再试', async () => {
    const source = fakeModelSource({ mode: 'fail' });
    const ctx = await bed.create({ localEngine: fakeEngine(), ...autoDownloadOptions(source, { autoDownloadCooldownMs: 150 }) });
    // 离线与流式两个模型的首次自动尝试都失败了再记基线（两次尝试各自完成，先后不定）
    await waitFor(() => ctx.asr.status().models[0]?.download.phase === 'error' && ctx.asr.status().streaming.model.download.phase === 'error');
    expect(ctx.asr.status().models[0]?.download.error).toMatch(/所有下载源都失败.*HTTP 404/);
    const afterFirst = source.calls.length;
    expect(afterFirst).toBe(2);
    ctx.asr.noteSessionActive('sess-a'); // 冷却期内：不再试
    await sleep(30);
    expect(source.calls).toHaveLength(afterFirst);
    await sleep(150);
    source.mode = 'ok';
    ctx.asr.noteSessionActive('sess-b'); // 过了冷却期：再试一次（这回成功）
    await waitFor(() => ctx.asr.status().models[0]?.installed === true && ctx.asr.status().streaming.model.installed);
    expect(source.calls.length).toBeGreaterThan(afterFirst);
  });

  it('有语音会话进行时限速：状态里带 limitBytesPerSecond，超出一秒突发量的部分按限速慢下来', async () => {
    const source = fakeModelSource({ modelBytes: 96 * 1024 });
    const ctx = await bed.create({ localEngine: fakeEngine(), ...autoDownloadOptions(source, { autoDownloadDelayMs: 60_000, sessionDownloadBytesPerSecond: 64 * 1024 }) });
    ctx.asr.noteSessionActive('sess-live');
    const startedAt = Date.now();
    await waitFor(() => ctx.asr.status().models[0]?.download.limitBytesPerSecond === 64 * 1024);
    await waitFor(() => ctx.asr.status().models[0]?.installed === true);
    // 96KB + 2KB，令牌桶满桶 64KB 先过，剩下约 34KB 按 64KB/s ≈ 0.5s
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(350);
  });
});
