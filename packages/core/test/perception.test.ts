/**
 * perception 插件单测（注入假引擎，不触 native 模型）：
 * - 人脸迟滞状态机（连续 2 帧 fire / 5 帧清除 / 每人冷却 / abstain 冻结）；
 * - gallery 注册（均值嵌入）/ 三态匹配（固定假 embedding）；
 * - feedAudio → KWS 命中 → rule-gate G1→G2→G3 全链路（speak 上小脑通道）；
 * - feedFrame → 匹配+迟滞 → face 规则触发；忙时丢帧；
 * - 模型缺失优雅降级（能力 disabled + status 报缺失清单，不崩不抛）；
 * - 进程内订阅 subscribe（会话外感知通道 /ws/perception 的事件出口）：命中送订阅者、退订后不再送、订阅者抛错不拦 rule-gate；
 *   网关 feedAudio 收 s16le 原字节（Uint8Array 视图，含非零 byteOffset）解码后喂引擎。
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage, Rule } from '@cpmo/protocol';
import { BUS_TOPIC_CEREBELLUM_STANDALONE, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import * as perceptionPlugin from '../src/plugins/perception';
import {
  FaceGallery,
  FaceHysteresis,
  type FaceEngine,
  type FaceObservation,
  type KwsEngine,
  type KwsEngineOptions,
} from '../src/plugins/perception';

const contexts: Context[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for: ${label}`);
}

// ─── 假引擎 ──────────────────────────────────────────────────

class FakeKwsEngine implements KwsEngine {
  options: KwsEngineOptions | undefined;
  fedFrames: Float32Array[] = [];
  running = false;

  start(options: KwsEngineOptions): void {
    this.options = options;
    this.running = true;
  }

  feed(samples: Float32Array): void {
    this.fedFrames.push(samples);
  }

  stop(): void {
    this.running = false;
  }

  emitHit(keyword: string): void {
    this.options?.onHit(keyword);
  }
}

/** 按 JPEG 首字节分流的假人脸引擎：0x01→张三脸，0x02→陌生脸，0x00→无人脸。 */
class FakeFaceEngine implements FaceEngine {
  constructor(private readonly byMarker: Record<number, FaceObservation[]>) {}
  async init(): Promise<void> {}
  async detectAndEmbed(jpeg: Buffer): Promise<FaceObservation[]> {
    return this.byMarker[jpeg[0] ?? 0] ?? [];
  }
  dispose(): void {}
}

const unit = (values: number[]): Float32Array => {
  const vec = Float32Array.from(values);
  let norm = 0;
  for (const v of values) norm += v * v;
  norm = Math.sqrt(norm) || 1;
  return vec.map((v) => v / norm);
};

const EMB_ZHANGSAN = unit([1, 0, 0, 0]);
/** 与张三 cosine≈0.38（0.30-0.45 之间 → abstain）。 */
const EMB_NEAR = unit([0.38, 0.9249, 0, 0]);
const EMB_STRANGER = unit([0, 0, 1, 0]);

const observation = (embedding: Float32Array): FaceObservation => ({
  bbox: [0, 0, 100, 100],
  score: 0.9,
  embedding,
});

async function buildCtx(plugin: perceptionPlugin.PerceptionPluginConfig): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(ruleGatePlugin);
  ctx.plugin(perceptionPlugin, plugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function speakRule(id: string, trigger: Rule['trigger'], text: string): Rule {
  return {
    id,
    source: 'user',
    trigger,
    action: { kind: 'speak', payload: { text } },
    priority: 2,
    cooldown_ms: 0,
    enabled: true,
  };
}

// ─── 迟滞状态机（纯逻辑） ────────────────────────────────────

describe('FaceHysteresis', () => {
  const build = (cooldownMs = 0) =>
    new FaceHysteresis(() => ({ hitFrames: 2, clearFrames: 5, cooldownMs }));
  const zhangsan = { personId: 'p1', personName: '张三', similarity: 0.9 };

  it('连续 2 帧命中才 fire，present 期间不重复 fire', () => {
    const machine = build();
    expect(machine.observe([zhangsan], [], 1_000)).toEqual([]);
    expect(machine.observe([zhangsan], [], 2_000)).toHaveLength(1);
    expect(machine.observe([zhangsan], [], 3_000)).toEqual([]);
    expect(machine.isPresent('p1')).toBe(true);
  });

  it('5 帧未见清除，再连续命中可再 fire（无冷却）', () => {
    const machine = build();
    machine.observe([zhangsan], [], 1);
    machine.observe([zhangsan], [], 2);
    for (let frame = 0; frame < 5; frame += 1) machine.observe([], [], 10 + frame);
    expect(machine.isPresent('p1')).toBe(false);
    machine.observe([zhangsan], [], 100);
    expect(machine.observe([zhangsan], [], 101)).toHaveLength(1);
  });

  it('每人冷却：清除后再进场，冷却期内不 fire、冷却期满恢复', () => {
    const machine = build(60_000);
    machine.observe([zhangsan], [], 1_000);
    expect(machine.observe([zhangsan], [], 2_000)).toHaveLength(1);
    for (let frame = 0; frame < 5; frame += 1) machine.observe([], [], 3_000 + frame);
    machine.observe([zhangsan], [], 10_000);
    expect(machine.observe([zhangsan], [], 11_000)).toEqual([]); // 冷却期内
    for (let frame = 0; frame < 5; frame += 1) machine.observe([], [], 20_000 + frame);
    machine.observe([zhangsan], [], 70_000);
    expect(machine.observe([zhangsan], [], 71_000)).toHaveLength(1); // 冷却期满
  });

  it('abstain 冻结：既不累计命中也不累计未见', () => {
    const machine = build();
    machine.observe([zhangsan], [], 1);
    machine.observe([zhangsan], [], 2); // fire，present
    for (let frame = 0; frame < 10; frame += 1) machine.observe([], ['p1'], 10 + frame);
    expect(machine.isPresent('p1')).toBe(true); // 弃权帧不推进清除
  });
});

// ─── gallery（固定假 embedding） ─────────────────────────────

describe('FaceGallery', () => {
  async function buildGallery(): Promise<{ ctx: Context; gallery: FaceGallery }> {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    await ctx.start();
    contexts.push(ctx);
    return { ctx, gallery: new FaceGallery(ctx.sqlite.db, () => ({ hit: 0.45, reject: 0.3 })) };
  }

  it('注册取均值嵌入；三态匹配（hit/abstain/reject）', async () => {
    const { gallery } = await buildGallery();
    const person = gallery.register('张三', [EMB_ZHANGSAN, unit([0.95, 0.1, 0, 0])]);
    expect(person.sampleCount).toBe(2);
    expect(gallery.count()).toBe(1);

    expect(gallery.match(EMB_ZHANGSAN).verdict).toBe('hit');
    expect(gallery.match(EMB_ZHANGSAN).personId).toBe(person.personId);
    expect(gallery.match(EMB_NEAR).verdict).toBe('abstain');
    expect(gallery.match(EMB_STRANGER).verdict).toBe('reject');
  });

  it('空库 reject；删除后不再命中', async () => {
    const { gallery } = await buildGallery();
    expect(gallery.match(EMB_ZHANGSAN).verdict).toBe('reject');
    const person = gallery.register('张三', [EMB_ZHANGSAN]);
    expect(gallery.delete(person.personId)).toBe(true);
    expect(gallery.delete(person.personId)).toBe(false);
    expect(gallery.match(EMB_ZHANGSAN).verdict).toBe('reject');
  });
});

// ─── 插件全链路（假引擎注入） ────────────────────────────────

describe('perception 插件', () => {
  it('feedAudio → KWS 命中 → G2 keyword 规则 → G3 speak 上小脑通道', async () => {
    const kws = new FakeKwsEngine();
    const ctx = await buildCtx({ kwsEngine: kws, faceEngine: new FakeFaceEngine({}) });
    ctx.ruleGate.upsertRule(speakRule('rule_wake', { kind: 'keyword', params: { keyword: '小助手' } }, '我在'));

    expect(kws.running).toBe(true);
    // 旁路副本：PCM16 喂入被转成 float32 交给引擎
    ctx.perception.feedAudio(Int16Array.from([16384, -16384]));
    expect(kws.fedFrames).toHaveLength(1);
    expect(kws.fedFrames[0]?.[0]).toBeCloseTo(0.5, 3);

    const spoken: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_CEREBELLUM_STANDALONE, (message) => void spoken.push(message), { subscriber: 'test:perception' });
    kws.emitHit('小助手');
    await waitFor(() => spoken.length === 1, 'speak message');
    expect(spoken[0]?.summary).toBe('我在');
  });

  it('feedFrame → gallery 匹配 + 迟滞（2 帧 fire 一次）→ face 规则触发；陌生脸不触发', async () => {
    const face = new FakeFaceEngine({
      1: [observation(EMB_ZHANGSAN)],
      2: [observation(EMB_STRANGER)],
      0: [],
    });
    const ctx = await buildCtx({ kwsEngine: new FakeKwsEngine(), faceEngine: face });
    await waitFor(() => ctx.perception.status().face.running, 'face engine running');
    // 注册张三（1 张照片，marker=1）
    const person = await ctx.perception.registerPerson('张三', [Buffer.from([1])]);
    ctx.ruleGate.upsertRule(
      speakRule('rule_face', { kind: 'face', params: { personId: person.personId } }, '张三你好'),
    );
    const spoken: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_CEREBELLUM_STANDALONE, (message) => void spoken.push(message), { subscriber: 'test:perception' });

    await ctx.perception.feedFrame(Buffer.from([1])); // 第 1 帧：迟滞未达标
    expect(spoken).toHaveLength(0);
    await ctx.perception.feedFrame(Buffer.from([1])); // 第 2 帧：fire
    await waitFor(() => spoken.length === 1, 'face speak');
    expect(spoken[0]?.summary).toBe('张三你好');
    await ctx.perception.feedFrame(Buffer.from([1])); // present 期间不重复 fire
    await ctx.perception.feedFrame(Buffer.from([2])); // 陌生脸 reject
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(spoken).toHaveLength(1);
  });

  it('registerPerson 校验：照片数 1-3、未检出人脸报错', async () => {
    const face = new FakeFaceEngine({ 1: [observation(EMB_ZHANGSAN)], 0: [] });
    const ctx = await buildCtx({ kwsEngine: new FakeKwsEngine(), faceEngine: face });
    await waitFor(() => ctx.perception.status().face.running, 'face engine running');
    await expect(ctx.perception.registerPerson('x', [])).rejects.toThrow('1-3');
    await expect(
      ctx.perception.registerPerson('x', [Buffer.from([1]), Buffer.from([1]), Buffer.from([1]), Buffer.from([1])]),
    ).rejects.toThrow('1-3');
    await expect(ctx.perception.registerPerson('x', [Buffer.from([0])])).rejects.toThrow('未检出人脸');
  });

  it('模型缺失：能力降级 disabled，status 报缺失清单，feed/注册不崩', async () => {
    // 空模型目录 + 不注入引擎 → 真实路径走缺失检查（不会加载 native）
    const emptyDir = mkdtempSync(path.join(tmpdir(), 'cpm-models-empty-'));
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(configCenterPlugin);
    ctx.plugin(ruleGatePlugin);
    await ctx.start();
    contexts.push(ctx);
    // 先落配置再装插件：构造时即读到空目录（不摸 data/models 的真模型）
    ctx.configCenter.set('perception', 'modelsDir', emptyDir);
    ctx.plugin(perceptionPlugin);
    await waitFor(() => ctx.perception !== undefined, 'perception plugin loaded');

    const status = ctx.perception.status();
    expect(status.kws.running).toBe(false);
    expect(status.kws.modelsPresent).toBe(false);
    expect(status.kws.missingModels.length).toBeGreaterThan(0);
    expect(status.face.running).toBe(false);
    expect(status.face.missingModels).toContain('face/det_500m.onnx');

    // 降级后 API 不崩：音频静默丢弃，帧返回原因，注册报未就绪
    ctx.perception.feedAudio(Int16Array.from([0, 0]));
    const frame = await ctx.perception.feedFrame(Buffer.from([1]));
    expect(frame.processed).toBe(false);
    await expect(ctx.perception.registerPerson('x', [Buffer.from([1])])).rejects.toThrow('未就绪');
  });

  it('createPerceptionGateway：status/persons/register/delete 走通（base64 入参）', async () => {
    const face = new FakeFaceEngine({ 1: [observation(EMB_ZHANGSAN)] });
    const ctx = await buildCtx({ kwsEngine: new FakeKwsEngine(), faceEngine: face });
    await waitFor(() => ctx.perception.status().face.running, 'face engine running');
    const gateway = perceptionPlugin.createPerceptionGateway(ctx.perception);
    expect(gateway).toBeDefined();
    if (!gateway) return;
    const person = await gateway.registerPerson({
      name: '张三',
      images: [Buffer.from([1]).toString('base64')],
    });
    expect(gateway.listPersons().map((item) => item.personId)).toContain(person.personId);
    expect(gateway.status().galleryCount).toBe(1);
    expect(gateway.deletePerson(person.personId)).toBe(true);
    expect(gateway.deletePerson(person.personId)).toBe(false);
  });

  it('subscribe：唤醒词命中送订阅者（同一份事件也照常进 rule-gate）；退订后不再送；订阅者抛错不拦 rule-gate', async () => {
    const kws = new FakeKwsEngine();
    const ctx = await buildCtx({ kwsEngine: kws, faceEngine: new FakeFaceEngine({}) });
    ctx.ruleGate.upsertRule(speakRule('rule_wake', { kind: 'keyword', params: { keyword: '小助手' } }, '我在'));
    const spoken: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_CEREBELLUM_STANDALONE, (message) => void spoken.push(message), { subscriber: 'test:perception' });
    const seen: string[] = [];
    const unsubscribeBroken = ctx.perception.subscribe(() => {
      throw new Error('订阅者自己坏了');
    });
    const unsubscribe = ctx.perception.subscribe((event) => {
      seen.push(`${event.kind}:${event.keyword ?? ''}`);
    });
    kws.emitHit('小助手');
    expect(seen).toEqual(['wake:小助手']);
    await waitFor(() => spoken.length === 1, 'speak message despite broken listener');
    unsubscribe();
    unsubscribeBroken();
    kws.emitHit('小助手');
    expect(seen).toEqual(['wake:小助手']);
  });

  it('createPerceptionGateway：feedAudio 按 s16le 解码原字节（尊重 byteOffset）；subscribe 透传', async () => {
    const kws = new FakeKwsEngine();
    const ctx = await buildCtx({ kwsEngine: kws, faceEngine: new FakeFaceEngine({}) });
    const gateway = perceptionPlugin.createPerceptionGateway(ctx.perception);
    if (!gateway?.feedAudio || !gateway.subscribe) throw new Error('网关应带 feedAudio / subscribe');
    // 前面垫 2 字节，取后 4 字节的视图：两个样本 16384 / -16384
    const backing = Buffer.alloc(6);
    backing.writeInt16LE(16384, 2);
    backing.writeInt16LE(-16384, 4);
    gateway.feedAudio(new Uint8Array(backing.buffer, backing.byteOffset + 2, 4));
    expect(kws.fedFrames).toHaveLength(1);
    expect(Array.from(kws.fedFrames[0] ?? [])).toEqual([0.5, -0.5]);
    const keywords: string[] = [];
    const unsubscribe = gateway.subscribe((event) => keywords.push(event.keyword ?? ''));
    kws.emitHit('小助手');
    unsubscribe();
    kws.emitHit('小助手');
    expect(keywords).toEqual(['小助手']);
  });
});
