/**
 * perception 插件 —— G2 感知规则的信号源（architecture.md §4，选型 2026-08-31）。
 *
 * 能力：
 * - 唤醒词：sherpa-onnx KeywordSpotter（wenetspeech-3.3M，拼音免训练自定义词），
 *   silero-VAD 门控，worker_threads 隔离（kws-engine.ts）；关键词列表进配置中心，
 *   拼音行自动生成（pinyin.ts）；
 * - 人脸：onnxruntime-node + SCRFD-500M 检测 + 5 点对齐 + ArcFace-mbf 嵌入
 *   （face-engine.ts）；gallery 注册匹配（gallery.ts）+ 迟滞状态机（hysteresis.ts）；
 * - 输入源与主干 agent 解耦：暴露 feedAudio(pcm16)/feedFrame(jpeg) API，
 *   接线（交互端上行旁路副本）由验证阶段完成，测试注入假引擎喂数据。
 *
 * 纪律（实战教训）：
 * - 感知音频用独立通道不做 NS/AGC/AEC（桌宠教训——处理过的流会吃掉远场唤醒）；
 * - 每级命中/丢弃打 trace；
 * - 模型缺失一律优雅降级（precheck warn + 能力 disabled），绝不崩主进程。
 *
 * 事件出口：命中产生 PerceptionEvent{kind:'wake'|'face', …} → ruleGate.handlePerception
 * 走 G1→G2→G3；同时经 AgentBus topic 'perception' 广播（观测 + 大脑可见）；另有进程内订阅 subscribe()
 * （admin-server 的会话外感知通道 /ws/perception 据此把唤醒词命中推给桌宠，「喊名字开始对话」，docs/desktop-pet.md §11）。
 *
 * 音频入口两路，喂的是同一个 KWS 流：会话中 = interaction-bridge 的上行旁路副本；会话外 = /ws/perception（桌宠开着
 * pet.wakeToTalk 时的裸采集流）。两路不并存：/ws/perception 在有语音会话时丢弃上行，桌宠在会话开始时立即放掉空闲麦克风。
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { z } from 'zod';
import {
  BUS_PRIORITY,
  type FacePersonSummary,
  type FaceRegisterRequest,
  type PerceptionEngineStatus,
  type PerceptionEvent,
  type PerceptionGateway,
  type PerceptionStatus,
} from '@cpmo/protocol';
import {
  BUS_TOPIC_PERCEPTION,
  FACE_DEFAULT_CLEAR_FRAMES,
  FACE_DEFAULT_HIT_FRAMES,
  FACE_DEFAULT_HIT_THRESHOLD,
  FACE_DEFAULT_PERSON_COOLDOWN_MS,
  FACE_DEFAULT_REJECT_THRESHOLD,
  KWS_DEFAULT_KEYWORDS_SCORE,
  KWS_DEFAULT_KEYWORDS_THRESHOLD,
  METRIC_KIND_PERCEPTION_EVENT,
  PERCEPTION_MODELS_DIR,
} from '../../constants';
import { ConfigurablePlugin, defineConfigSpec } from '../../services/configurable';
import { OnnxFaceEngine, type FaceEngine, type FaceObservation } from './face-engine';
import { FaceGallery } from './gallery';
import { FaceHysteresis, type FaceFrameObservation } from './hysteresis';
import { WorkerKwsEngine, pcm16ToFloat32, type KwsEngine } from './kws-engine';
import { kwsKeywordLines } from './pinyin';
// 类型侧引入以激活 Context 模块增强（ctx.ruleGate / ctx.traceLog）
import type {} from '../rule-gate';
import type {} from '../trace-log';

export * from './face-engine';
export * from './gallery';
export * from './hysteresis';
export * from './kws-engine';
export * from './pinyin';

declare module 'cordis' {
  interface Context {
    perception: PerceptionCenter;
  }
}

/** 模型目录布局（scripts/download-models.mjs 与此严格一致）。 */
export function perceptionModelPaths(dir: string): {
  vad: string;
  kws: { encoder: string; decoder: string; joiner: string; tokens: string };
  face: { det: string; rec: string };
} {
  const kws = path.join(dir, 'kws');
  return {
    vad: path.join(dir, 'silero_vad.onnx'),
    kws: {
      encoder: path.join(kws, 'encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
      decoder: path.join(kws, 'decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
      joiner: path.join(kws, 'joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx'),
      tokens: path.join(kws, 'tokens.txt'),
    },
    face: {
      det: path.join(dir, 'face', 'det_500m.onnx'),
      rec: path.join(dir, 'face', 'w600k_mbf.onnx'),
    },
  };
}

export const perceptionConfigSpec = defineConfigSpec({
  namespace: 'perception',
  label: '唤醒与人脸检测',
  description: '唤醒与人脸检测（内部名 perception · G2）：唤醒词 KWS 与人脸触发引擎；模型缺失时对应能力自动降级为 disabled。',
  schema: z.object({
    kwsEnabled: z.boolean(),
    keywords: z.array(z.string()),
    kwsScore: z.number().positive(),
    kwsThreshold: z.number().positive(),
    faceEnabled: z.boolean(),
    faceHitThreshold: z.number(),
    faceRejectThreshold: z.number(),
    faceHitFrames: z.number().int().min(1),
    faceClearFrames: z.number().int().min(1),
    facePersonCooldownMs: z.number().int().nonnegative(),
    modelsDir: z.string(),
  }),
  defaults: {
    kwsEnabled: true,
    keywords: ['小助手'],
    kwsScore: KWS_DEFAULT_KEYWORDS_SCORE,
    kwsThreshold: KWS_DEFAULT_KEYWORDS_THRESHOLD,
    faceEnabled: true,
    faceHitThreshold: FACE_DEFAULT_HIT_THRESHOLD,
    faceRejectThreshold: FACE_DEFAULT_REJECT_THRESHOLD,
    faceHitFrames: FACE_DEFAULT_HIT_FRAMES,
    faceClearFrames: FACE_DEFAULT_CLEAR_FRAMES,
    facePersonCooldownMs: FACE_DEFAULT_PERSON_COOLDOWN_MS,
    modelsDir: '',
  },
  uiHints: {
    kwsEnabled: { label: '唤醒词开关', help: '关闭后不跑 KWS worker。', tier: 'common' },
    keywords: {
      label: '唤醒词列表',
      help: '中文词，拼音 KWS 行自动生成（含叠词/「在吗」变体）。桌宠开着「喊名字开始对话」（pet.wakeToTalk）时，喊这里的任一个词即开始对话。',
      tier: 'common',
    },
    kwsScore: { label: 'KWS boost 分', help: '越大越易命中（远讲实测 2.5）。', tier: 'advanced' },
    kwsThreshold: { label: 'KWS 判定阈值', help: '越小越易命中（远讲实测 0.20）。', tier: 'advanced' },
    faceEnabled: { label: '人脸触发开关', help: '关闭后 feedFrame 直接丢帧。', tier: 'common' },
    faceHitThreshold: { label: '人脸命中阈值', help: 'cosine ≥ 此值命中（默认 0.45）。', tier: 'advanced' },
    faceRejectThreshold: { label: '人脸拒绝阈值', help: 'cosine < 此值拒绝；两阈值之间弃权。', tier: 'advanced' },
    faceHitFrames: { label: '命中帧数', help: '连续 N 帧命中才 fire（迟滞）。', tier: 'advanced' },
    faceClearFrames: { label: '清除帧数', help: '连续 M 帧未见即离场。', tier: 'advanced' },
    facePersonCooldownMs: { label: '每人冷却（ms）', help: '同一人 fire 后的最小间隔。', tier: 'common' },
    modelsDir: { label: '模型目录', help: '留空用 data/models（scripts/download-models.mjs 默认落点）。', tier: 'advanced' },
  },
});

/** 插件级注入项（仅进程内对象；测试注入假引擎，绕过 native 模型加载）。 */
export interface PerceptionPluginConfig {
  kwsEngine?: KwsEngine;
  faceEngine?: FaceEngine;
}

interface EngineRuntime {
  running: boolean;
  detail?: string;
}

export class PerceptionCenter extends ConfigurablePlugin<typeof perceptionConfigSpec.schema> {
  readonly gallery: FaceGallery;
  readonly hysteresis: FaceHysteresis;
  private readonly kwsEngine: KwsEngine;
  private readonly injectedFaceEngine: FaceEngine | undefined;
  private faceEngine: FaceEngine | undefined;
  private readonly engineInjected: { kws: boolean; face: boolean };
  private kwsRuntime: EngineRuntime = { running: false };
  private faceRuntime: EngineRuntime = { running: false };
  /** 人脸帧处理串行化：忙时丢帧（1fps 节奏下丢帧无害，绝不排队积压）。 */
  private frameBusy = false;
  /** 人脸引擎初始化在途 promise（配置热变更防并发重建）。 */
  private faceInit: Promise<void> | undefined;
  /** 进程内命中订阅者（subscribe；与 rule-gate / AgentBus 并列的第三个出口）。 */
  private readonly listeners = new Set<(event: PerceptionEvent) => void>();

  constructor(ctx: Context, pluginConfig: PerceptionPluginConfig = {}) {
    super(ctx, perceptionConfigSpec);
    this.kwsEngine = pluginConfig.kwsEngine ?? new WorkerKwsEngine();
    this.injectedFaceEngine = pluginConfig.faceEngine;
    this.engineInjected = {
      kws: pluginConfig.kwsEngine !== undefined,
      face: pluginConfig.faceEngine !== undefined,
    };
    this.gallery = new FaceGallery(ctx.sqlite.db, () => ({
      hit: this.config.faceHitThreshold,
      reject: this.config.faceRejectThreshold,
    }));
    this.hysteresis = new FaceHysteresis(() => ({
      hitFrames: this.config.faceHitFrames,
      clearFrames: this.config.faceClearFrames,
      cooldownMs: this.config.facePersonCooldownMs,
    }));
    this.setup();
    ctx.on('dispose', () => {
      this.kwsEngine.stop();
      this.faceEngine?.dispose();
    });
  }

  /** 配置热生效：整套引擎按新配置重建。 */
  protected override onConfigChanged(): void {
    this.setup();
  }

  private modelsDir(): string {
    const dir = this.config.modelsDir.trim();
    return dir !== '' ? dir : PERCEPTION_MODELS_DIR;
  }

  /** 缺失模型清单（注入假引擎时视为齐备——测试路径）。 */
  private missingModels(kind: 'kws' | 'face'): string[] {
    if (this.engineInjected[kind]) return [];
    const paths = perceptionModelPaths(this.modelsDir());
    const required: Array<[string, string]> =
      kind === 'kws'
        ? [
            ['silero_vad.onnx', paths.vad],
            ['kws/encoder(int8)', paths.kws.encoder],
            ['kws/decoder(int8)', paths.kws.decoder],
            ['kws/joiner(int8)', paths.kws.joiner],
            ['kws/tokens.txt', paths.kws.tokens],
          ]
        : [
            ['face/det_500m.onnx', paths.face.det],
            ['face/w600k_mbf.onnx', paths.face.rec],
          ];
    return required.filter(([, file]) => !existsSync(file)).map(([name]) => name);
  }

  /** precheck warn：模型缺失/初始化失败只降级 + 告警，绝不抛出。 */
  private warn(kind: string, message: string, data?: unknown): void {
    this.ctx.traceLog?.append(kind, message, data);
    this.ctx.logger?.warn?.('[perception] %s', message);
  }

  // ─── 引擎装配（可重入：配置热变更即重建） ────────────────────

  private setup(): void {
    this.setupKws();
    void this.setupFace();
  }

  private setupKws(): void {
    this.kwsEngine.stop();
    this.kwsRuntime = { running: false };
    const config = this.config;
    if (!config.kwsEnabled) {
      this.kwsRuntime.detail = '配置关闭';
      return;
    }
    const missing = this.missingModels('kws');
    if (missing.length > 0) {
      this.kwsRuntime.detail = `模型缺失：${missing.join('、')}（运行 scripts/download-models.mjs）`;
      this.warn('perception.precheck', `KWS 降级停用——${this.kwsRuntime.detail}`);
      return;
    }
    const { lines, skipped } = kwsKeywordLines(config.keywords);
    if (skipped.length > 0) {
      this.warn('perception.kws.keywords', `唤醒词无法转拼音已跳过：${skipped.join('、')}`);
    }
    if (lines.length === 0) {
      this.kwsRuntime.detail = '无有效唤醒词';
      this.warn('perception.precheck', 'KWS 降级停用——唤醒词列表为空或全部无法转拼音');
      return;
    }
    const paths = perceptionModelPaths(this.modelsDir());
    try {
      this.kwsEngine.start({
        modelPaths: {
          vadModel: paths.vad,
          encoder: paths.kws.encoder,
          decoder: paths.kws.decoder,
          joiner: paths.kws.joiner,
          tokens: paths.kws.tokens,
        },
        keywordsFileContent: `${lines.join('\n')}\n`,
        keywordsScore: config.kwsScore,
        keywordsThreshold: config.kwsThreshold,
        onHit: (keyword) => this.onKeywordHit(keyword),
        onFatal: (error) => {
          this.kwsRuntime = { running: false, detail: error };
          this.warn('perception.kws.fatal', `KWS 引擎失败降级：${error}`);
        },
      });
      this.kwsRuntime = { running: true };
    } catch (error) {
      this.kwsRuntime = { running: false, detail: String(error) };
      this.warn('perception.kws.fatal', `KWS 启动失败降级：${String(error)}`);
    }
  }

  private async setupFace(): Promise<void> {
    // 等上一次初始化收尾，防止热变更竞态叠加
    if (this.faceInit !== undefined) await this.faceInit.catch(() => undefined);
    this.faceEngine?.dispose();
    this.faceEngine = undefined;
    this.faceRuntime = { running: false };
    this.hysteresis.reset();
    const config = this.config;
    if (!config.faceEnabled) {
      this.faceRuntime.detail = '配置关闭';
      return;
    }
    const missing = this.missingModels('face');
    if (missing.length > 0) {
      this.faceRuntime.detail = `模型缺失：${missing.join('、')}（运行 scripts/download-models.mjs）`;
      this.warn('perception.precheck', `人脸触发降级停用——${this.faceRuntime.detail}`);
      return;
    }
    const paths = perceptionModelPaths(this.modelsDir());
    const engine =
      this.injectedFaceEngine ??
      new OnnxFaceEngine({ detModelPath: paths.face.det, recModelPath: paths.face.rec });
    this.faceInit = engine
      .init()
      .then(() => {
        this.faceEngine = engine;
        this.faceRuntime = { running: true };
      })
      .catch((error: unknown) => {
        this.faceRuntime = { running: false, detail: `初始化失败：${String(error)}` };
        this.warn('perception.face.fatal', `人脸引擎初始化失败降级：${String(error)}`);
      });
    await this.faceInit;
  }

  // ─── 输入 API（与主干解耦：接线方/测试直接调用） ─────────────

  /** PCM16 (16k mono s16le) 入口：交互端上行旁路副本 / 会话外感知通道（/ws/perception）；KWS 未运行时静默丢弃。 */
  feedAudio(pcm16: Int16Array | Buffer): void {
    if (!this.kwsRuntime.running) return;
    this.kwsEngine.feed(pcm16ToFloat32(pcm16));
  }

  /**
   * 订阅命中事件（唤醒词 / 人脸；与送 rule-gate 的是同一份）；返回退订函数。
   * 订阅者抛错只记 trace，不影响其它订阅者与 rule-gate 链路。
   */
  subscribe(listener: (event: PerceptionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 视频帧（JPEG）入口，1fps 节奏调用。返回本帧处理结论（测试/调试可读）；
   * 引擎未运行或上一帧还在处理时丢帧（打 trace，不排队不积压）。
   */
  async feedFrame(jpeg: Buffer): Promise<{ processed: boolean; reason?: string }> {
    if (!this.faceRuntime.running || this.faceEngine === undefined) {
      return { processed: false, reason: this.faceRuntime.detail ?? '人脸引擎未运行' };
    }
    if (this.frameBusy) {
      this.ctx.traceLog?.append('perception.frame.dropped', '上一帧处理中，本帧丢弃');
      return { processed: false, reason: 'busy' };
    }
    this.frameBusy = true;
    try {
      const observations = await this.faceEngine.detectAndEmbed(jpeg);
      this.processFaceObservations(observations);
      return { processed: true };
    } catch (error) {
      this.warn('perception.frame.error', `人脸帧处理失败：${String(error).slice(0, 200)}`);
      return { processed: false, reason: String(error) };
    } finally {
      this.frameBusy = false;
    }
  }

  /** 帧内全部人脸 → gallery 三态匹配 → 迟滞状态机 → fire 事件。 */
  private processFaceObservations(observations: FaceObservation[], now: number = Date.now()): void {
    const hits: FaceFrameObservation[] = [];
    const abstained: string[] = [];
    const seenPersons = new Set<string>();
    for (const observation of observations) {
      const match = this.gallery.match(observation.embedding);
      if (match.verdict === 'hit' && match.personId !== undefined && !seenPersons.has(match.personId)) {
        seenPersons.add(match.personId);
        hits.push({
          personId: match.personId,
          personName: match.personName ?? match.personId,
          similarity: match.similarity,
        });
      } else if (match.verdict === 'abstain' && match.personId !== undefined) {
        abstained.push(match.personId);
      } else if (match.verdict === 'reject') {
        this.ctx.traceLog?.append('perception.face.reject', `人脸拒绝（相似度 ${match.similarity.toFixed(3)}）`);
      }
    }
    const fires = this.hysteresis.observe(hits, abstained, now);
    for (const fire of fires) {
      this.dispatch({
        kind: 'face',
        personId: fire.personId,
        personName: fire.personName,
        confidence: fire.similarity,
        ts: now,
      });
    }
  }

  private onKeywordHit(keyword: string): void {
    this.dispatch({ kind: 'wake', keyword, confidence: 1, ts: Date.now() });
  }

  /** 命中出口：trace + metrics + AgentBus 广播 + rule-gate G1→G2→G3。 */
  private dispatch(event: PerceptionEvent): void {
    const label = event.kind === 'wake' ? `唤醒词「${event.keyword ?? ''}」` : `人脸「${event.personName ?? event.personId ?? ''}」`;
    this.ctx.traceLog?.append('perception.hit', `${label}命中（confidence=${event.confidence.toFixed(3)}）`, event);
    this.ctx.metrics?.record({
      kind: METRIC_KIND_PERCEPTION_EVENT,
      refId: event.kind === 'wake' ? event.keyword : event.personId,
      value: event.confidence,
      payload: { kind: event.kind },
    });
    this.ctx.bus.publish({
      topic: BUS_TOPIC_PERCEPTION,
      priority: BUS_PRIORITY.HIGH,
      summary: `${label}命中`,
      source: 'perception',
    });
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (error) {
        this.ctx.traceLog?.append('perception.listener.error', `感知订阅者处理失败：${String(error).slice(0, 200)}`);
      }
    }
    void this.ctx.ruleGate?.handlePerception(event);
  }

  // ─── gallery 注册 API（admin-server 网关走这里） ─────────────

  /** 注册一个人：1-3 张 JPEG，各取最大人脸嵌入求均值。 */
  async registerPerson(name: string, jpegs: Buffer[]): Promise<FacePersonSummary> {
    if (name.trim() === '') throw new Error('name 不能为空');
    if (jpegs.length < 1 || jpegs.length > 3) throw new Error('注册需要 1-3 张照片');
    if (!this.faceRuntime.running || this.faceEngine === undefined) {
      throw new Error(`人脸引擎未就绪：${this.faceRuntime.detail ?? 'disabled'}`);
    }
    const embeddings: Float32Array[] = [];
    for (let i = 0; i < jpegs.length; i += 1) {
      // 服务端压缩规整：EXIF 摆正 + 长边 ≤1024（客户端已压过也无妨；对外接口/脚本直传原图在此兜底）
      let jpeg = jpegs[i] as Buffer;
      if (this.faceEngine.normalizeForRegister !== undefined) {
        try {
          jpeg = (await this.faceEngine.normalizeForRegister(jpeg)).jpeg;
        } catch (error) {
          throw new Error(`第 ${i + 1} 张照片无法解码（需 JPEG/PNG/WebP）：${String(error).slice(0, 120)}`);
        }
      }
      const observations = await this.faceEngine.detectAndEmbed(jpeg);
      const best = observations[0];
      if (best === undefined) throw new Error(`第 ${i + 1} 张照片未检出人脸`);
      embeddings.push(best.embedding);
    }
    const person = this.gallery.register(name.trim(), embeddings);
    this.ctx.traceLog?.append('perception.face.registered', `人脸注册：${person.name}（${person.sampleCount} 张）`, person);
    return person;
  }

  // ─── 状态（管理界面「感知状态卡」） ──────────────────────────

  status(): PerceptionStatus {
    const kwsMissing = this.missingModels('kws');
    const faceMissing = this.missingModels('face');
    const engineStatus = (
      enabled: boolean,
      missing: string[],
      runtime: EngineRuntime,
    ): PerceptionEngineStatus => ({
      enabled,
      modelsPresent: missing.length === 0,
      missingModels: missing,
      running: runtime.running,
      ...(runtime.detail !== undefined ? { detail: runtime.detail } : {}),
    });
    return {
      kws: engineStatus(this.config.kwsEnabled, kwsMissing, this.kwsRuntime),
      face: engineStatus(this.config.faceEnabled, faceMissing, this.faceRuntime),
      galleryCount: this.gallery.count(),
    };
  }
}

/** admin-server 感知网关（gateway 模式：路由只依赖 @cpmo/protocol 的接口）。 */
export function createPerceptionGateway(perception: PerceptionCenter | undefined): PerceptionGateway | undefined {
  if (!perception) return undefined;
  return {
    status: () => perception.status(),
    listPersons: () => perception.gallery.list(),
    registerPerson: async (request: FaceRegisterRequest) => {
      const jpegs = (request.images ?? []).map((image) => Buffer.from(image, 'base64'));
      return perception.registerPerson(request.name, jpegs);
    },
    deletePerson: (personId: string) => perception.gallery.delete(personId),
    // 会话外感知通道（/ws/perception）：Uint8Array → Buffer 视图（不拷贝），按 s16le 解码
    feedAudio: (pcm16: Uint8Array) => perception.feedAudio(Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength)),
    subscribe: (listener) => perception.subscribe(listener),
  };
}

export const name = 'perception';
/** metrics/traceLog/ruleGate 为可选依赖：缺席时打点/链路静默跳过（引擎照常可测）。 */
export const inject = {
  sqlite: { required: true },
  bus: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  metrics: { required: false },
  traceLog: { required: false },
  ruleGate: { required: false },
};

export function apply(ctx: Context, config: PerceptionPluginConfig = {}): void {
  ctx.provide('perception', new PerceptionCenter(ctx, config));
}
