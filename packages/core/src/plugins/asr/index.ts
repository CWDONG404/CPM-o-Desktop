/**
 * asr 插件 —— 语音转写：本机自启（sherpa-onnx 离线模型，默认）或配置的外部服务。
 *
 * - namespace 'asr'（spec.ts）：enabled 默认 true（老库从没改过的 false 种子由 migrateAsrDefaultOn 换新）；
 *   provider = local | remote 开关，两套字段在设置页联动显示；
 * - transcribe(wavPath)：local 交给本机引擎（worker 线程里解码，单飞 FIFO，local-engine.ts），
 *   remote 走外部服务（remote.ts：OpenAI-compatible / DashScope 三档）；外部每段成败记账（remote-health.ts：
 *   就绪清单 / 设置页如实显示最近一次失败的时间与原因），本机模型已下载且 remoteFallbackLocal 开着时这一段改用本机转写
 *   （回退绝不触发下载）；未启用 / 未就绪 / 失败一律抛错，调用方（recording 回填旁路）catch 后静默降级 text_source=none；
 * - 本机模型不进安装包：本机方式开着而模型缺失时在后台自动下载（时机见 local-auto-download.ts：启动后几秒 / 改设置 /
 *   会话开始且过了冷却期；下载本身见 local-model-store.ts / local-download.ts：hf-mirror → ModelScope，断点续传 + SHA256 +
 *   磁盘余量），放 <数据根>/models/asr/；有语音会话进行时下载限速让路，不跟 O5 音频流抢带宽；
 * - 会话期间常驻：recording 建会话态时 noteSessionActive（本机方式下 pin 预热），会话结束 noteSessionEnded，空闲 N 分钟后释放；
 *   外部方式不预热（回退时才按需加载）；
 * - 两遍式（asr.streaming，本机方式默认开）：recording 在 VAD 开段 / 段内每块 / 收段时调 streamBegin / streamAudio / streamEnd，
 *   流式小模型在另一个 worker 里出临时字（streaming-engine.ts），经回调交给 recording → 交互桥下发 transcript.partial；
 *   定稿仍是收段后的离线 transcribe。流式模型与离线模型都下好才出临时字（免得临时字出来了、定稿却出不来又被撤掉）；
 * - 专有名词纠错（hotwords.ts，asr.hotwordCorrections）：定稿（本机 / 外部 / 外部失败改本机）与临时字都在规整之后过一遍表，
 *   有替换就记一条流水账 asr.hotword（临时字每段每个替换只记一次）；
 * - 密钥取值纪律：配置中心 asr.apiKey > 环境变量 ASR_API_KEY；
 * - 测试接缝：fetchImpl / 本机引擎替身 / 引擎与下载调参 / 自动下载开关与时机（进程内对象，页面可配内容一律走配置中心）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { ASR_LOCAL_MODEL_IDS, type AsrGateway, type AsrLocalModelId, type AsrModelId, type AsrModelVerifyResult, type AsrStatus } from '@cpmo/protocol';
import { ENV_ASR_API_KEY, asrModelsRoot } from '../../constants';
import { ConfigurablePlugin, resolveSecret } from '../../services/configurable';
import { AsrAutoDownloader, autoDownloadAllowedByEnv, type AsrAutoDownloadTrigger } from './local-auto-download';
import { LocalAsrEngine, type LocalAsrEngineLike, type LocalAsrEngineOptions } from './local-engine';
import { AsrModelStore, type AsrModelStoreOptions } from './local-model-store';
import {
  ASR_STREAMING_MODEL_ID,
  asrModelSizeBytes,
  asrRecognizerConfig,
  asrStreamingRecognizerConfig,
  autoAsrModelId,
  clampAsrThreads,
  resolveAsrModelId,
} from './local-models';
import { transcribeRemote } from './remote';
import { RemoteAsrHealth } from './remote-health';
import { StreamingAsrEngine, type StreamingAsrEngineLike, type StreamingAsrEngineOptions } from './streaming-engine';
import { describeHotwordHits, hotwordTable, type HotwordHit } from './hotwords';
import { normalizeLocalTranscript } from './text-normalize';
import { asrConfigSpec, migrateAsrDefaultOn, migrateLegacyAsrConfig } from './spec';
// 类型侧引入以激活 Context 模块增强（ctx.traceLog）
import type {} from '../trace-log';

export { asrConfigSpec } from './spec';
export { ASR_LOCAL_MODELS } from './local-models';

declare module 'cordis' {
  interface Context {
    asr: AsrCenter;
  }
}

/** silero VAD（感知插件同一份，随包 / download-models.mjs 落 <数据根>/models/silero_vad.onnx）。 */
const SILERO_VAD = { rel: 'silero_vad.onnx', size: 1_807_522, sha256: 'a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28' };
const MB = 1024 * 1024;
/** 临时字纠错的「已记过流水账」登记最多留几段（先进先出；收段后流式还会回最后一次临时全文，所以不在收段时删）。 */
const PARTIAL_HIT_SEGMENTS_MAX = 64;
/** 有语音会话进行时的模型下载限速（字节/秒）：1MiB/s，228MB 约 4 分钟；没有会话时全速。 */
export const ASR_SESSION_DOWNLOAD_BYTES_PER_SECOND = 1 * MB;

/** 插件级注入项（仅进程内对象，测试用）。 */
export interface AsrPluginConfig {
  /** HTTP 实现注入（外部服务转写与模型下载共用；缺省全局 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 本机引擎替身（缺省真实 LocalAsrEngine）。 */
  localEngine?: LocalAsrEngineLike;
  /** 真实引擎的调参（测试注入假 worker 脚本等）。 */
  engine?: LocalAsrEngineOptions;
  /** 模型根目录（缺省 CPM_ASR_MODELS_DIR，再缺省 <数据根>/models/asr）；silero VAD 在它的上一级。 */
  modelsRoot?: string;
  /** 模型下载调参 / 下载源替换。 */
  modelStore?: Omit<AsrModelStoreOptions, 'onChange' | 'log' | 'fetchImpl'>;
  /** 本机物理内存（字节；auto 选模型用，缺省 os.totalmem()）。 */
  totalMemoryBytes?: number;
  /** 本机方式开着而模型缺失时自动下载（缺省看环境变量 CPM_ASR_AUTO_DOWNLOAD：没关就开）。 */
  autoDownload?: boolean;
  /** 启动后多久开始自动下载（ms，缺省 3000）。 */
  autoDownloadDelayMs?: number;
  /** 会话开始时重试自动下载的冷却（ms，缺省 10 分钟）。 */
  autoDownloadCooldownMs?: number;
  /** 有语音会话进行时的下载限速（字节/秒，缺省 1MiB/s；0 = 不限速）。 */
  sessionDownloadBytesPerSecond?: number;
  /** 外部转写熔断调参（连续失败几段后多久内直接走本机）。 */
  remoteBreaker?: { failures?: number; skipMs?: number };
  /** 流式引擎替身（缺省真实 StreamingAsrEngine）。 */
  streamingEngine?: StreamingAsrEngineLike;
  /** 真实流式引擎的调参（测试注入 worker 脚本等）。 */
  streaming?: StreamingAsrEngineOptions;
}

export class AsrCenter extends ConfigurablePlugin<typeof asrConfigSpec.schema> {
  private readonly fetchImpl: typeof fetch;
  private readonly engine: LocalAsrEngineLike;
  private readonly streaming: StreamingAsrEngineLike;
  private readonly models: AsrModelStore;
  private readonly totalMemoryBytes: number;
  /** 正在删除的模型（删完之前不让引擎加载它）。 */
  private readonly deleting = new Set<AsrModelId>();
  /** 进行中的语音会话（recording 建会话态 → 会话结束）：本机方式下 pin 住模型；有会话时下载限速。 */
  private readonly activeSessions = new Set<string>();
  /** 引擎当前是否替 activeSessions 持有 pin（= 上次装配时是本机方式）。 */
  private pinnedLocal = false;
  private readonly remoteHealth: RemoteAsrHealth;
  private readonly autoDownloader: AsrAutoDownloader;
  /** 临时字纠错：每段已经记过流水账的替换（同一段的临时全文反复下发，同一个替换只记一次）。 */
  private readonly partialHits = new Map<string, Set<string>>();

  constructor(ctx: Context, options: AsrPluginConfig = {}) {
    // 旧配置兼容：注册期校验会按新枚举剔掉配置文件里旧写法的 provider，先把原值记下来（见 spec.ts）
    const legacyFileProvider = ctx.configCenter.getFile(asrConfigSpec.namespace, 'provider');
    super(ctx, asrConfigSpec);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.totalMemoryBytes = options.totalMemoryBytes ?? os.totalmem();
    const log = (kind: string, message: string, data?: unknown): void => this.ctx.traceLog?.append(kind, message, data);
    this.engine = options.localEngine ?? new LocalAsrEngine({ ...options.engine, log });
    this.streaming = options.streamingEngine ?? new StreamingAsrEngine({ ...options.streaming, log });
    this.remoteHealth = new RemoteAsrHealth({ ...(options.remoteBreaker?.failures !== undefined ? { breakerFailures: options.remoteBreaker.failures } : {}), ...(options.remoteBreaker?.skipMs !== undefined ? { breakerSkipMs: options.remoteBreaker.skipMs } : {}), log });
    const sessionLimit = options.sessionDownloadBytesPerSecond ?? ASR_SESSION_DOWNLOAD_BYTES_PER_SECOND;
    const defaultModelsRoot = options.modelsRoot ?? asrModelsRoot();
    this.models = new AsrModelStore(() => this.customModelsDir() ?? defaultModelsRoot, {
      ...options.modelStore,
      // 有语音会话进行时限速（每块现查，会话一结束就恢复全速）
      download: { maxBytesPerSecond: () => (this.activeSessions.size > 0 && sessionLimit > 0 ? sessionLimit : undefined), ...options.modelStore?.download },
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      log,
      onChange: () => this.refreshLocal(true),
    });
    // eslint-disable-next-line no-console
    migrateLegacyAsrConfig(ctx.configCenter, legacyFileProvider, (message) => console.warn(message));
    // eslint-disable-next-line no-console
    migrateAsrDefaultOn(ctx.configCenter, (message) => console.info(message));
    this.autoDownloader = new AsrAutoDownloader({
      enabled: options.autoDownload ?? autoDownloadAllowedByEnv(),
      ...(options.autoDownloadDelayMs !== undefined ? { delayMs: options.autoDownloadDelayMs } : {}),
      ...(options.autoDownloadCooldownMs !== undefined ? { cooldownMs: options.autoDownloadCooldownMs } : {}),
      want: () => (this.localMode() && this.customModelsDir() === undefined ? [this.effectiveModelId(), ...(this.config.streaming ? [ASR_STREAMING_MODEL_ID] : [])] : []),
      installed: (id) => this.models.installed(id),
      busy: (id) => this.models.downloading(id) || this.deleting.has(id),
      start: (id, trigger) => this.startAutoDownload(id, trigger),
    });
    this.refreshLocal(false);
    this.autoDownloader.scheduleStartup();
    ctx.on('dispose', () => {
      this.autoDownloader.dispose();
      void this.models.dispose();
      void this.engine.stop();
      void this.streaming.stop();
    });
  }

  /** 配置热生效：模型 / 线程 / 开关变化即重新装配本机引擎（同一模型同一线程数不重启）；该就绪的模型变了就检查自动下载。 */
  protected override onConfigChanged(): void {
    // 构造期间（迁移写配置）基类就会回调：字段还没就位时跳过，构造末尾会装配一次
    if (this.engine === undefined || this.models === undefined) return;
    this.refreshLocal(true);
    this.autoDownloader?.onConfigChanged();
  }

  /**
   * WAV 文件 → 文字（空串 = 无可识别语音、不算故障）。未启用 / 本机未就绪 / 未配端点 / 网络失败均抛错——
   * 调用方（recording 回填旁路）catch 后静默降级，不反噬音频链路。
   */
  async transcribe(wavPath: string): Promise<string> {
    return this.correct(await this.transcribeRaw(wavPath), 'final');
  }

  /** 定稿（纠错前）：本机 / 外部 / 外部失败改用本机。 */
  private async transcribeRaw(wavPath: string): Promise<string> {
    if (!this.enabled) throw new Error(this.disabledNotice());
    const config = this.config;
    if (config.provider === 'local') return normalizeLocalTranscript((await this.engine.transcribe(wavPath)).text.trim());
    // 外部服务连续失败、熔断窗口内：能回退就别再白等外部服务（超时要 30 秒）
    if (this.remoteHealth.breakerOpen() && this.canFallbackLocal()) return this.transcribeFallback(wavPath, undefined);
    try {
      const apiKey = resolveSecret(this.ctx.configCenter, asrConfigSpec.namespace, 'apiKey', ENV_ASR_API_KEY);
      const text = await transcribeRemote(wavPath, config, apiKey, this.fetchImpl);
      this.remoteHealth.noteSuccess();
      return text;
    } catch (error) {
      const failure = this.remoteHealth.noteFailure(error);
      if (!this.canFallbackLocal()) throw error;
      return this.transcribeFallback(wavPath, failure.error);
    }
  }

  /**
   * 专有名词纠错（asr.hotwordCorrections，规整之后）：有替换就记一条流水账；临时字同一段的同一个替换只记一次
   * （临时全文每 0.25–0.65 秒重发一遍）。旁路纪律：出任何错都原样返回。
   */
  private correct(text: string, stage: 'final' | 'partial', utteranceId?: string): string {
    try {
      const result = hotwordTable(this.config.hotwordCorrections).apply(text);
      if (result.hits.length === 0) return text;
      let hits: HotwordHit[] = result.hits;
      if (stage === 'partial' && utteranceId !== undefined) {
        const seen = this.partialHits.get(utteranceId) ?? new Set<string>();
        hits = result.hits.filter((hit) => !seen.has(`${hit.matched}\u0000${hit.to}`));
        for (const hit of hits) seen.add(`${hit.matched}\u0000${hit.to}`);
        if (!this.partialHits.has(utteranceId)) {
          if (this.partialHits.size >= PARTIAL_HIT_SEGMENTS_MAX) this.partialHits.delete(this.partialHits.keys().next().value as string);
          this.partialHits.set(utteranceId, seen);
        }
      }
      if (hits.length > 0) {
        this.ctx.traceLog?.append('asr.hotword', `语音转写纠错（${stage === 'final' ? '定稿' : '临时字'}）：${describeHotwordHits(hits)}`, {
          stage,
          ...(utteranceId !== undefined ? { utteranceId } : {}),
          hits: hits.map((hit) => ({ from: hit.from, matched: hit.matched, to: hit.to })),
          before: text,
          after: result.text,
        });
      }
      return result.text;
    } catch {
      return text;
    }
  }

  /** 会话开始（recording 建会话态）：本机方式下预热模型，会话期间常驻；模型还缺就看要不要（再）自动下载。旁路纪律：永不抛错。 */
  noteSessionActive(sessionId: string): void {
    try {
      this.activeSessions.add(sessionId);
      if (this.pinnedLocal) {
        this.engine.pin(sessionId);
        this.streaming.pin(sessionId);
      }
      this.autoDownloader.onSessionStart();
    } catch {
      // 旁路
    }
  }

  /** 会话结束：不再拦着空闲释放（下载随之恢复全速）。 */
  noteSessionEnded(sessionId: string): void {
    try {
      this.activeSessions.delete(sessionId);
      this.engine.unpin(sessionId);
      this.streaming.unpin(sessionId);
    } catch {
      // 旁路
    }
  }

  /**
   * 两遍式第一遍：VAD 开段时开始一段流式转写（opening = 开段时已有的音频，16kHz PCM16），临时全文经 onText 回调
   * （约每 0.25–0.65 秒、只在变了时）。不出临时字（关着 / 外部方式 / 模型没齐 / 流式线程失败）返回 false。旁路纪律：永不抛错。
   */
  streamBegin(utteranceId: string, opening: Uint8Array, onText: (text: string) => void): boolean {
    try {
      if (!this.streamingActive()) return false;
      return this.streaming.begin(utteranceId, opening, (text) => onText(this.correct(text, 'partial', utteranceId)));
    } catch {
      return false;
    }
  }

  /** 段内后续的音频块（只在 streamBegin 返回 true 的段上调）。 */
  streamAudio(utteranceId: string, pcm: Uint8Array): void {
    try {
      this.streaming.audio(utteranceId, pcm);
    } catch {
      // 旁路
    }
  }

  /** 收段：流式补静音收尾，回最后一次临时全文；定稿由收段后的 transcribe 出。 */
  streamEnd(utteranceId: string): void {
    try {
      this.streaming.end(utteranceId);
    } catch {
      // 旁路
    }
  }

  status(): AsrStatus {
    const config = this.config;
    return {
      enabled: this.enabled,
      provider: config.provider,
      localModel: config.localModel,
      effectiveModelId: this.effectiveModelId(),
      autoModelId: autoAsrModelId(this.totalMemoryBytes),
      totalMemoryBytes: this.totalMemoryBytes,
      threads: clampAsrThreads(config.localThreads),
      modelsRoot: this.models.root,
      models: ASR_LOCAL_MODEL_IDS.map((id) => this.models.info(id)),
      engine: { ...this.engine.status(), idleReleaseMinutes: config.localIdleMinutes },
      autoDownload: this.autoDownloader.enabled,
      remote: this.remoteHealth.snapshot({ enabled: config.remoteFallbackLocal, ready: config.remoteFallbackLocal && this.fallbackModelReady() }),
      streaming: {
        enabled: config.streaming,
        active: this.streamingActive(),
        model: this.models.info(ASR_STREAMING_MODEL_ID),
        engine: this.streaming.status(),
      },
    };
  }

  /** 开始（或续传）下载；force=true 先删掉已有文件再下（「重新下载」：会先等正在用它的识别线程退出）。 */
  downloadModel(id: string, options: { force?: boolean } = {}): AsrStatus {
    const spec = this.models.spec(id);
    this.autoDownloader.noteUserDownload(spec.id);
    if (options.force === true) {
      // 文件要被删掉重下：先把引擎从这个模型上撤下来，等 worker 真正退出后再动文件（没在用它就不打扰在用的模型）
      const unload = this.unloaderFor(spec.id);
      this.deleting.add(spec.id);
      this.refreshLocal(false);
      void unload()
        .then(() => {
          this.deleting.delete(spec.id);
          this.models.download(spec.id, { force: true });
        })
        .catch(() => this.deleting.delete(spec.id))
        .finally(() => this.refreshLocal(true));
    } else {
      this.models.download(spec.id);
    }
    this.refreshLocal(false);
    return this.status();
  }

  /** 用户自定义的模型目录（asr.modelsDir 非空）：自定义目录不自动下载模型。 */
  private customModelsDir(): string | undefined {
    const value = this.config.modelsDir.trim();
    return value === '' ? undefined : value;
  }

  /** 核验盘上模型文件（逐文件体积 + SHA256；不下载不删除）。 */
  async verifyModel(id: string): Promise<AsrModelVerifyResult> {
    return this.models.verify(id);
  }

  /** 删除模型文件：先取消在途下载；引擎正在用它的话先撤下来并等 worker 退出，再删（删别的模型不打扰在用的）。 */
  async deleteModel(id: string): Promise<AsrStatus> {
    const spec = this.models.spec(id);
    // 用户手动删的：本次运行里不再自动把它下回来（见 local-auto-download.ts）
    this.autoDownloader.noteUserRemoved(spec.id);
    const unload = this.unloaderFor(spec.id);
    this.deleting.add(spec.id);
    try {
      this.refreshLocal(false);
      await unload();
      await this.models.remove(spec.id);
    } finally {
      this.deleting.delete(spec.id);
      this.refreshLocal(true);
    }
    return this.status();
  }

  // ─── 内部 ───────────────────────────────────────────────

  private effectiveModelId(): AsrLocalModelId {
    return resolveAsrModelId(this.config.localModel, this.totalMemoryBytes);
  }

  /** 本机方式：开着且转写方式是本机。 */
  private localMode(): boolean {
    return this.enabled && this.config.provider === 'local';
  }

  /** 删 / 重下某个模型前要先撤下哪个引擎（没在用它就什么都不等）。 */
  private unloaderFor(id: AsrModelId): () => Promise<void> {
    if (id === ASR_STREAMING_MODEL_ID) return () => this.streaming.unload();
    return this.engine.status().modelId === id ? () => this.engine.unload() : () => Promise.resolve();
  }

  /** 流式模型齐备、没在下 / 删。 */
  private streamingModelReady(): boolean {
    const id = ASR_STREAMING_MODEL_ID;
    return this.models.installed(id) && !this.models.downloading(id) && !this.deleting.has(id);
  }

  /** 现在出不出临时字：本机方式 + 流式开着 + 流式与离线模型都齐 + 流式线程没失败。 */
  private streamingActive(): boolean {
    return this.localMode() && this.config.streaming && this.streamingModelReady() && this.fallbackModelReady() && this.streaming.status().state !== 'failed';
  }

  /** 生效模型已齐备、没在下载 / 删除（外部失败时回退本机的前提；回退绝不触发下载）。 */
  private fallbackModelReady(): boolean {
    const id = this.effectiveModelId();
    return this.models.installed(id) && !this.models.downloading(id) && !this.deleting.has(id);
  }

  /** 外部方式下这一段能否改用本机转写。 */
  private canFallbackLocal(): boolean {
    return this.enabled && this.config.provider === 'remote' && this.config.remoteFallbackLocal && this.fallbackModelReady();
  }

  /** 外部失败（或熔断窗口内）改用本机转写；本机也失败时把两边原因拼在一起抛出。 */
  private async transcribeFallback(wavPath: string, remoteError: string | undefined): Promise<string> {
    try {
      const text = normalizeLocalTranscript((await this.engine.transcribe(wavPath)).text.trim());
      this.remoteHealth.noteFallback();
      return text;
    } catch (error) {
      const local = error instanceof Error ? error.message : String(error);
      throw new Error(`${remoteError ?? '外部转写连续失败（暂停尝试中）'}；改用本机转写也失败：${local}`);
    }
  }

  private startAutoDownload(id: AsrModelId, trigger: AsrAutoDownloadTrigger): void {
    try {
      if (this.customModelsDir() !== undefined) return;
      const spec = this.models.spec(id);
      const why = trigger === 'startup' ? '启动后' : trigger === 'config' ? '设置变更后' : '会话开始时';
      this.ctx.traceLog?.append('asr.local.download', `${why}发现本机转写模型 ${spec.label} 缺失，后台自动下载（约 ${Math.round(asrModelSizeBytes(spec) / MB)}MB）`, { trigger });
      this.models.download(id);
      this.refreshLocal(false);
    } catch (error) {
      this.ctx.traceLog?.append('asr.local.download', `本机转写模型自动下载没能开始：${String(error)}`);
    }
  }

  /** 本机方式与外部方式切换时，替进行中的会话补 pin / 放 pin（外部方式不预热模型）。 */
  private syncPins(): void {
    const local = this.localMode();
    if (local === this.pinnedLocal) return;
    this.pinnedLocal = local;
    for (const sessionId of this.activeSessions) {
      if (local) {
        this.engine.pin(sessionId);
        this.streaming.pin(sessionId);
      } else {
        this.engine.unpin(sessionId);
        this.streaming.unpin(sessionId);
      }
    }
  }

  /** 本机引擎现在不能用的原因（undefined = 可用）：本机方式，或外部方式下回退本机要用。 */
  private localUnavailableReason(): string | undefined {
    if (!this.enabled) return this.disabledNotice();
    const local = this.config.provider === 'local';
    if (!local && !this.config.remoteFallbackLocal) return '转写方式是外部服务（asr.provider=remote），本机转写未启用';
    const id = this.effectiveModelId();
    const spec = this.models.spec(id);
    if (this.deleting.has(id)) return `本机模型 ${spec.label} 正在删除 / 重新下载`;
    if (this.models.downloading(id)) return `本机模型 ${spec.label} 下载中`;
    if (!this.models.installed(id)) {
      if (!local) return `转写方式是外部服务；本机模型 ${spec.label} 未下载，外部失败时无法改用本机`;
      const how = this.autoDownloader?.enabled === true ? '会在后台自动下载' : '设置 › 模型与端点 › 更多模型能力 › 语音转文字 › 下载模型';
      return `本机模型 ${spec.label} 未下载（约 ${Math.round(asrModelSizeBytes(spec) / MB)}MB，${how}）`;
    }
    return undefined;
  }

  /** 按当前配置与模型状态装配本机引擎；retry=true 时顺带清掉失败标记（改了设置 / 模型重下完后再试一次）。 */
  private refreshLocal(retry: boolean): void {
    try {
      const config = this.config;
      this.syncPins();
      this.engine.setIdleRelease(config.localIdleMinutes * 60_000);
      this.refreshStreaming(retry);
      const reason = this.localUnavailableReason();
      if (reason !== undefined) {
        this.engine.configure(undefined, reason);
        return;
      }
      const modelId = this.effectiveModelId();
      const spec = this.models.spec(modelId);
      const threads = clampAsrThreads(config.localThreads);
      const dir = this.models.dir(spec.id);
      const vadModel = path.join(path.dirname(this.models.root), SILERO_VAD.rel);
      const hasVad = fileSize(vadModel) === SILERO_VAD.size;
      this.engine.configure({
        modelId,
        key: `${spec.id}|${dir}|${threads}|${hasVad ? 'vad' : 'novad'}|${config.localLanguage}`,
        recognizerConfig: asrRecognizerConfig(spec, this.models.root, threads, config.localLanguage),
        files: [
          { path: path.join(dir, spec.model.rel), sha256: spec.model.sha256 },
          { path: path.join(dir, spec.tokens.rel), sha256: spec.tokens.sha256 },
          ...(hasVad ? [{ path: vadModel, sha256: SILERO_VAD.sha256 }] : []),
        ],
        ...(hasVad ? { vadModel } : {}),
      });
      if (retry) this.engine.resetFailure();
    } catch (error) {
      this.ctx.traceLog?.append('asr.local.config', `本机转写装配失败：${String(error)}`);
    }
  }

  /** 按配置与模型状态装配流式引擎（本机方式 + asr.streaming + 流式模型齐备才有目标）。 */
  private refreshStreaming(retry: boolean): void {
    try {
      const config = this.config;
      this.streaming.setIdleRelease(config.localIdleMinutes * 60_000);
      const spec = this.models.spec(ASR_STREAMING_MODEL_ID);
      let reason: string | undefined;
      if (!this.localMode()) reason = '边说边出字只在本机转写方式下可用';
      else if (!config.streaming) reason = '边说边出字已关闭（asr.streaming=false）';
      else if (this.deleting.has(spec.id)) reason = `流式模型 ${spec.label} 正在删除 / 重新下载`;
      else if (this.models.downloading(spec.id)) reason = `流式模型 ${spec.label} 下载中`;
      else if (!this.models.installed(spec.id)) reason = `流式模型 ${spec.label} 未下载（约 ${Math.round(asrModelSizeBytes(spec) / MB)}MB）`;
      if (reason !== undefined) {
        this.streaming.configure(undefined, reason);
        return;
      }
      const dir = this.models.dir(spec.id);
      this.streaming.configure({
        modelId: ASR_STREAMING_MODEL_ID,
        key: `${spec.id}|${dir}`,
        recognizerConfig: asrStreamingRecognizerConfig(spec, this.models.root),
        files: [
          { path: path.join(dir, spec.model.rel), sha256: spec.model.sha256 },
          { path: path.join(dir, spec.tokens.rel), sha256: spec.tokens.sha256 },
        ],
      });
      if (retry) this.streaming.resetFailure();
    } catch (error) {
      this.ctx.traceLog?.append('asr.stream.config', `流式转写装配失败：${String(error)}`);
    }
  }
}

function fileSize(file: string): number | undefined {
  try {
    return fs.statSync(file).size;
  } catch {
    return undefined;
  }
}

/** admin-server 语音转写网关（与 createPerceptionGateway 同一模式）。 */
export function createAsrGateway(asr: AsrCenter | undefined): AsrGateway | undefined {
  if (asr === undefined) return undefined;
  return {
    status: () => asr.status(),
    downloadModel: (id, options) => asr.downloadModel(id, options),
    deleteModel: (id) => asr.deleteModel(id),
    verifyModel: (id) => asr.verifyModel(id),
  };
}

export const name = 'asr';
export const inject = {
  sqlite: { required: true },
  configCenter: { required: true },
  configRegistry: { required: true },
  traceLog: { required: false },
};

export function apply(ctx: Context, config: AsrPluginConfig = {}): void {
  ctx.provide('asr', new AsrCenter(ctx, config));
}
