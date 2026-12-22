/**
 * 会话切换 · 插件装配中心：默认 enabled=false 不装编排（attach 忽略、trigger 回停用说明）；开启后挂载会话、计量、手动触发走通整条链
 * （brain 缺席 → text 失败降级 recent）、切换记录落库、代次可查；关闭即卸载；admin 网关转调。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { RotationHost, SessionRotationMessage } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as rotationPlugin from '../src/plugins/session-rotation';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function waitFor(cond: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function createCenter() {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(rotationPlugin);
  await tick();
  if (!ctx.sessionRotation) throw new Error('plugin failed to load');
  contexts.push(ctx);
  return ctx;
}

function fakeHost(sessionId = 'sess_1') {
  const frames: SessionRotationMessage[] = [];
  const cutovers: string[] = [];
  const cutoverOptions: Array<{ trigger: string; mediaMode?: 'audio' | 'video' }> = [];
  let generation = 1;
  let mediaMode: 'audio' | 'video' = 'audio';
  const host: RotationHost = {
    sessionId,
    // 与 bridge 一样是取值器：中途启用视频后随切换变 video
    get mediaMode() {
      return mediaMode;
    },
    startedAt: Date.now() - 10_000,
    generation: () => generation,
    snapshot: () => ({ aiSpeaking: false, pendingToolCall: false, openToolCalls: 0, pendingForegroundToolCall: false, runningDelegations: [], lastUserSpeechAt: null, lastUserInputAt: null, backendReady: true, lastUnitIndex: 7 }),
    cutover: async (carryover, options) => {
      cutovers.push(carryover);
      cutoverOptions.push({ trigger: options.trigger, ...(options.mediaMode !== undefined ? { mediaMode: options.mediaMode } : {}) });
      if (options.mediaMode !== undefined) mediaMode = options.mediaMode;
      generation += 1;
      return { generation, initChars: 100, latencyMs: 900 };
    },
    emit: (frame) => frames.push(frame),
  };
  return { host, frames, cutovers, cutoverOptions };
}

const UNIT = { type: 'input.append', input_id: 'unit_001', input: { audio: 'AAAA', input_id: 'unit_001' } } as const;

describe('session-rotation 插件', () => {
  it('默认关闭：status 报 enabled=false；attach 被忽略；trigger 回停用说明；指定会话查不到', async () => {
    const ctx = await createCenter();
    const center = ctx.sessionRotation;
    expect(center.status()).toMatchObject({ enabled: false, phase: 'idle', generation: 1, strategy: 'text', contextTokens: 32_768 });
    const { host, frames } = fakeHost();
    center.attachHost(host);
    expect(center.status('sess_1')).toBeUndefined();
    expect(center.generationOf('sess_1')).toBe(1);
    center.observeOutbound(UNIT);
    expect(frames).toEqual([]);
    const result = await center.trigger();
    expect(result.accepted).toBe(false);
    expect(result.reason).toContain('已停用');
    expect(center.list('sess_1')).toEqual([]);
  });

  it('开启后：挂载会话、计量进 status、手动触发走到切换（brain 缺席 → recent）、记录落库、代次 +1；关闭即卸载', async () => {
    const ctx = await createCenter();
    const center = ctx.sessionRotation;
    ctx.configCenter.set('rotation', 'enabled', true);
    expect(await center.trigger()).toMatchObject({ accepted: false, reason: '当前没有进行中的会话' });
    const { host, frames, cutovers } = fakeHost();
    center.attachHost(host);
    center.observeOutbound(UNIT);
    expect(center.status('sess_1')).toMatchObject({ enabled: true, sessionId: 'sess_1', generation: 1, tokensEst: 20, phase: 'idle' });
    expect(center.status()).toMatchObject({ sessionId: 'sess_1' });
    expect(await center.trigger('nope')).toMatchObject({ accepted: false, reason: '该会话不在进行中' });
    expect(await center.trigger()).toEqual({ accepted: true, phase: 'armed' });
    await waitFor(() => center.list('sess_1').length === 1);
    const [record] = center.list('sess_1');
    expect(record).toMatchObject({ sessionId: 'sess_1', outcome: 'switched', strategy: 'recent', trigger: 'manual', fromGeneration: 1, toGeneration: 2, cutUnitIndex: 7, cutoverMs: 900, model: '' });
    expect(record?.id.startsWith('rot_')).toBe(true);
    expect(cutovers).toHaveLength(1);
    expect(center.generationOf('sess_1')).toBe(2);
    expect(frames.map((frame) => frame.phase)).toEqual(['idle', 'armed', 'compressing', 'ready', 'cutting', 'switched']); // 首个 unit 先发一条用量帧
    expect(center.status('sess_1')).toMatchObject({ generation: 2, tokensEst: 63, lastSwitchAt: expect.any(Number) }); // 100 字 / 1.6 → 63
    // 网关转调
    const gateway = rotationPlugin.createSessionRotationGateway(ctx);
    expect(await gateway?.status('sess_1')).toMatchObject({ generation: 2 });
    expect(await gateway?.list('sess_1')).toHaveLength(1);
    // 关闭：卸载编排；host 仍记着（中途启用视频还要用），代次是会话事实、不随开关归 1，会话结束才回 1
    ctx.configCenter.set('rotation', 'enabled', false);
    expect(center.status('sess_1')).toBeUndefined();
    expect(center.generationOf('sess_1')).toBe(2);
    center.detachHost('sess_1');
    expect(center.generationOf('sess_1')).toBe(1);
    center.detachHost('sess_1'); // 幂等
  });

  it('插件关着也能中途启用视频：switchMedia 走临时编排（只 recent、不调模型）、cutover 带 mediaMode、帧与记录 trigger=media、代次 +1；已是视频会话 / 指定会话不在 / 没有会话都被拒；会话结束后拆掉', async () => {
    const ctx = await createCenter();
    const center = ctx.sessionRotation;
    expect(await center.switchMedia(undefined, 'video')).toMatchObject({ accepted: false, reason: '当前没有进行中的会话' });
    const { host, frames, cutovers, cutoverOptions } = fakeHost();
    center.attachHost(host);
    expect(center.status('sess_1')).toBeUndefined(); // 关着：不计量、不报状态
    expect(await center.switchMedia('sess_2', 'video')).toMatchObject({ accepted: false, reason: '该会话不在进行中' });
    expect(await center.switchMedia(undefined, 'video')).toEqual({ accepted: true, phase: 'armed' });
    expect(await center.switchMedia('sess_1', 'video')).toMatchObject({ accepted: false, reason: '本会话已在切换流程中' });
    await waitFor(() => center.list('sess_1').length === 1);
    expect(cutoverOptions).toEqual([{ trigger: 'media', mediaMode: 'video' }]);
    expect(cutovers[0]).not.toContain('总览'); // recent：不调模型，没有整理过的记忆块
    expect(center.list('sess_1')[0]).toMatchObject({ trigger: 'media', strategy: 'recent', outcome: 'switched', fromGeneration: 1, toGeneration: 2, model: '' });
    expect(frames.map((frame) => frame.phase)).toEqual(['armed', 'compressing', 'ready', 'cutting', 'switched']);
    expect(frames.every((frame) => frame.trigger === 'media' && frame.mediaMode === 'video')).toBe(true);
    expect(center.generationOf('sess_1')).toBe(2);
    expect(host.mediaMode).toBe('video');
    expect(center.status('sess_1')).toBeUndefined();
    expect(await center.switchMedia('sess_1', 'video')).toMatchObject({ accepted: false, reason: '本会话已经是视频会话' });
    center.detachHost('sess_1');
    expect(await center.switchMedia(undefined, 'video')).toMatchObject({ accepted: false, reason: '当前没有进行中的会话' });
    expect(center.generationOf('sess_1')).toBe(1);
  });

  it('插件开着时 switchMedia 走该会话的正式编排（配置的记忆方案；brain 缺席 → 降级 recent），记录 trigger=media，状态里代次 +1', async () => {
    const ctx = await createCenter();
    const center = ctx.sessionRotation;
    ctx.configCenter.set('rotation', 'enabled', true);
    const { host, frames, cutoverOptions } = fakeHost('sess_9');
    center.attachHost(host);
    expect(center.status('sess_9')).toMatchObject({ enabled: true, phase: 'idle', generation: 1 });
    expect(await center.switchMedia('sess_9', 'video')).toEqual({ accepted: true, phase: 'armed' });
    await waitFor(() => center.list('sess_9').length === 1);
    expect(cutoverOptions).toEqual([{ trigger: 'media', mediaMode: 'video' }]);
    expect(center.list('sess_9')[0]).toMatchObject({ trigger: 'media', strategy: 'recent', outcome: 'switched', toGeneration: 2 });
    expect(frames.some((frame) => frame.phase === 'switched' && frame.mediaMode === 'video' && frame.generation === 2)).toBe(true);
    expect(center.status('sess_9')).toMatchObject({ generation: 2, phase: 'idle' });
    expect(host.mediaMode).toBe('video');
  });

  it('网关在插件缺席时为 undefined', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    await ctx.start();
    contexts.push(ctx);
    expect(rotationPlugin.createSessionRotationGateway(ctx)).toBeUndefined();
  });
});
