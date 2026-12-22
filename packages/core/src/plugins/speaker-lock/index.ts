/**
 * speakerLock 插件：CAM++ 声纹锁，嘈杂环境过滤非主人声音。
 *
 * - 会话级 SpeakerGate（gate.ts）：首句话隐式注册，后续按余弦相似度决定 pass/reject；
 * - recording 插件在 VAD onSegment 回调里调用 ctx.speakerLock?.decideSegment(...)；
 *   enforce 模式下 reject → shouldDiscard=true，段被静默丢弃（不落库、不转写、不进模型）；
 *   observe 模式：段正常走完，只打 traceLog；
 * - 模型（spec.ts SPEAKER_LOCK_MODEL）缺失 / 体积不符时静默降级，decideSegment 始终返回 shouldDiscard=false；
 * - 模型管理（model-store.ts，复用 asr/local-download.ts）：安装包不带模型。自动下载口径——mode 从 off 切到
 *   observe / enforce（用户明确开启；插件重新启用、模型目录改回自动同理）且模型缺失、目录是自动目录时后台下载一次；
 *   启动时 mode 已非 off 且缺模型也下一次（延迟 3 秒，不跟启动抢 I/O）；默认 mode=off 时绝不下载。
 *   自动下载失败（或用户本次运行里手动删了模型）后不再自动下，等用户在模型卡上点「下载 / 重试」；有语音会话时限速 1MiB/s。
 *   下载完成即 refreshEngine 热接上（worker 下次 embed 时按新文件加载），不用重启；
 *   自定义模型目录 = 文件由用户自己管：不自动下载，界面下载 / 删除都回明确报错；
 * - status()：模式、实际是否生效（effective）、默认模型元信息 + 盘上状态 + 下载进度、引擎状态（GET /speaker-lock/status）；
 * - 旁路纪律：任何失败都放行，绝不反噬音频时钟。
 */
import fs from 'node:fs';
import path from 'node:path';
import { Context } from 'cordis';
import { INPUT_SAMPLE_RATE, PCM16_BYTES_PER_SAMPLE, type SpeakerLockGateway, type SpeakerLockStatus } from '@cpmo/protocol';
import { PERCEPTION_MODELS_DIR } from '../../constants';
import { ConfigurablePlugin } from '../../services/configurable';
import { pcm16RmsDb } from '../o5-adapter/pcm';
import { SpeakerEmbeddingEngine } from './engine';
import { SpeakerGate, isHardReject, l2Normalize } from './gate';
import { ForegroundSpeakerGate, type ForegroundAction, type ForegroundDecisionRequest } from './foreground-gate';
import { SpeakerLockModelStore, type SpeakerLockModelStoreOptions } from './model-store';
import { SPEAKER_LOCK_MODEL, SPEAKER_LOCK_MODEL_DIR, SPEAKER_LOCK_NAMESPACE, speakerLockConfigSpec } from './spec';
// 类型侧引入以激活 Context 模块增强（ctx.traceLog）
import type {} from '../trace-log';

export { SPEAKER_LOCK_MODEL, SPEAKER_LOCK_MODEL_DIR, SPEAKER_LOCK_NAMESPACE, speakerLockConfigSpec } from './spec';
export { SpeakerGate, SPEAKER_SOURCE_USER, isHardReject, l2Normalize, type SpeakerDecision, type SpeakerMode, type SpeakerResult } from './gate';
export { ForegroundSpeakerGate, FOREGROUND_GATE_DEFAULT_GAP_MS, type ForegroundAction, type ForegroundDecisionRequest } from './foreground-gate';
export type { SpeakerEngineStatus } from './engine';
export { SpeakerLockModelStore, type SpeakerLockModelFile, type SpeakerLockModelStoreOptions } from './model-store';
export type { SpeakerLockStatus } from '@cpmo/protocol';

/** 账号级声纹录入所需的最短音频时长（秒）：低于此拒绝，免得中心向量不稳。 */
export const SPEAKER_LOCK_ENROLL_MIN_SEC = 3.0;
/** 前台流式门判「有声」的 RMS 阈值（dBFS，与交互桥上行 VAD 同口径）。 */
export const SPEAKER_LOCK_FOREGROUND_VOICE_RMS_DB = -45;
/** 账号级声纹持久化文件名（落在自动模型目录根下，与具体模型文件无关）。 */
export const SPEAKER_LOCK_ENROLLMENT_FILE = 'enrollment.json';

/** 启动后多久检查自动下载（ms）。 */
export const SPEAKER_LOCK_AUTO_DOWNLOAD_DELAY_MS = 3_000;
/** 有语音会话进行时的模型下载限速（字节/秒，同 ASR：1MiB/s，27MB 约半分钟）；没有会话时全速。 */
export const SPEAKER_LOCK_SESSION_DOWNLOAD_BYTES_PER_SECOND = 1024 * 1024;
/** 关掉自动下载的环境变量（值为 0 / false / off / no）。 */
export const ENV_SPEAKER_LOCK_AUTO_DOWNLOAD = 'CPM_SPEAKER_LOCK_AUTO_DOWNLOAD';

/** 进程级开关：环境变量没关就开。 */
export function speakerLockAutoDownloadAllowedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env[ENV_SPEAKER_LOCK_AUTO_DOWNLOAD] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(value);
}

declare module 'cordis' {
  interface Context {
    speakerLock: SpeakerLockCenter;
  }
}

/** recording.onSegment 使用的判定结果。 */
export interface SpeakerSegmentResult {
  /** true = enforce 模式且判定为非主人，段应被静默丢弃。 */
  shouldDiscard: boolean;
  decision: string;
  reason: string;
  score: number;
  hasScore: boolean;
}

interface SessionGate {
  gate: SpeakerGate;
  /** 前台实时流式门（首次 foregroundDecision 时按本会话门的 earlyScoreBytes 建）。 */
  fg?: ForegroundSpeakerGate;
}

/** 账号级声纹持久化记录（enrollment.json）。 */
interface StoredVoiceprint {
  centroid: Float32Array;
  enrolledSec: number;
  dim: number;
  updatedAt: number;
}

/** 插件级注入项（仅进程内对象，测试用）。 */
export interface SpeakerLockPluginConfig {
  /** worker 脚本（默认同目录 worker.js；测试注入假 worker）。 */
  workerScript?: string;
  /** 自动模型目录根（缺省 <数据根>/models/speaker；测试注入临时目录）。 */
  modelsRoot?: string;
  /** 模型仓参数（测试注入小假文件 / 假 fetch / 不重试）。 */
  modelStore?: Pick<SpeakerLockModelStoreOptions, 'file' | 'fetchImpl' | 'download'>;
  /** 自动下载（缺省看环境变量 CPM_SPEAKER_LOCK_AUTO_DOWNLOAD：没关就开）。 */
  autoDownload?: boolean;
  /** 启动后多久检查自动下载（ms，缺省 3 秒）。 */
  autoDownloadDelayMs?: number;
  /** 有会话时的下载限速（字节/秒；0 = 不限）。 */
  sessionDownloadBytesPerSecond?: number;
}

export class SpeakerLockCenter extends ConfigurablePlugin<typeof speakerLockConfigSpec.schema> {
  private readonly sessions = new Map<string, SessionGate>();
  /** 进行中的语音会话（recording 建会话态 → 会话结束）：有会话时模型下载限速。 */
  private readonly liveSessions = new Set<string>();
  private readonly engine: SpeakerEmbeddingEngine;
  private readonly models: SpeakerLockModelStore;
  private readonly modelsRoot: string;
  private readonly autoDownloadEnabled: boolean;
  private unavailableReason: string | undefined = '声纹锁未装配';
  /** 本次运行里不再自动下载：自动下载失败过 / 用户手动删了模型（用户点「下载 / 重试」解除）。 */
  private autoBlocked = false;
  /** 在跑的下载是自动发起的（失败后据此置 autoBlocked）。 */
  private autoTaskRunning = false;
  /** 上次配置是否「该有模型」（启用 + mode≠off + 自动目录）：false → true 才触发自动下载。 */
  private lastWanted = false;
  /** 正在删除模型：删完之前不让引擎加载。 */
  private deleting = false;
  private startupTimer: NodeJS.Timeout | undefined;
  private disposed = false;
  /** 账号级声纹（设置页主动录入）：持久化在 enrollmentPath；非空且维度匹配当前模型时，所有新会话门一建即 seed，开场即可信。 */
  private userVoiceprint: StoredVoiceprint | undefined;
  private readonly enrollmentPath: string;

  constructor(ctx: Context, options: SpeakerLockPluginConfig = {}) {
    super(ctx, speakerLockConfigSpec);
    const log = (kind: string, message: string, data?: unknown): void => this.ctx.traceLog?.append(kind, message, data);
    this.engine = new SpeakerEmbeddingEngine({ workerScript: options.workerScript ?? path.join(__dirname, 'worker.js'), log });
    this.modelsRoot = options.modelsRoot ?? path.join(PERCEPTION_MODELS_DIR, 'speaker');
    this.enrollmentPath = path.join(this.modelsRoot, SPEAKER_LOCK_ENROLLMENT_FILE);
    const sessionLimit = options.sessionDownloadBytesPerSecond ?? SPEAKER_LOCK_SESSION_DOWNLOAD_BYTES_PER_SECOND;
    this.models = new SpeakerLockModelStore({
      ...options.modelStore,
      // 有语音会话进行时限速（每块现查，会话一结束就恢复全速）
      download: { maxBytesPerSecond: () => (this.liveSessions.size > 0 && sessionLimit > 0 ? sessionLimit : undefined), ...options.modelStore?.download },
      log,
      onChange: () => this.onModelChanged(),
    });
    this.autoDownloadEnabled = options.autoDownload ?? speakerLockAutoDownloadAllowedByEnv();
    this.lastWanted = this.wantsModel();
    this.refreshEngine();
    this.loadEnrollment();
    // 启动时 mode 已非 off 且缺模型：延迟检查一次（定时器 unref，不拦进程退出）
    if (this.lastWanted && this.autoDownloadEnabled) {
      this.startupTimer = setTimeout(() => {
        this.startupTimer = undefined;
        this.maybeAutoDownload('startup');
      }, options.autoDownloadDelayMs ?? SPEAKER_LOCK_AUTO_DOWNLOAD_DELAY_MS);
      this.startupTimer.unref?.();
    }
    ctx.on('dispose', () => {
      this.disposed = true;
      if (this.startupTimer !== undefined) clearTimeout(this.startupTimer);
      void this.models.dispose();
      this.engine.stop();
    });
  }

  protected override onConfigChanged(): void {
    // 构造期基类可能在字段就位前回调
    if (this.engine === undefined || this.models === undefined) return;
    this.refreshEngine();
    // 「该有模型」从无到有（mode off → observe/enforce、重新启用、模型目录改回自动）= 用户明确要它：立刻检查自动下载
    const wanted = this.wantsModel();
    const was = this.lastWanted;
    this.lastWanted = wanted;
    if (wanted && !was) this.maybeAutoDownload('config');
    // 热更新所有活跃 gate 的运行参数（不重置中心向量——改设置不该让用户重新注册）
    const { mode, acceptThreshold, rejectThreshold, trustEnrollSec, earlyScoreSec } = this.config;
    for (const sg of this.sessions.values()) sg.gate.configure({ mode, acceptThreshold, rejectThreshold, trustEnrollSec, earlyScoreSec });
  }

  /**
   * 现在是否在门控：插件启用、mode≠off、模型可用。recording 据此决定收段后要不要等 decideSegment——
   * 不在门控时同步落库（与没有声纹锁时完全一样，不平白多一跳异步）。
   */
  get gating(): boolean {
    return this.enabled && this.config.mode !== 'off' && this.unavailableReason === undefined && this.engine.status().state !== 'failed';
  }

  /**
   * VAD 收段后调用（recording.onSegment）。
   *
   * - 停用 / mode=off / 模型不可用 → shouldDiscard=false；
   * - observe/enforce → 提取嵌入、走 Gate.decide()；
   * - enforce + reject → shouldDiscard=true；observe + reject → false（只打日志）。
   */
  async decideSegment(sessionId: string, pcm16: Buffer, durationSec: number): Promise<SpeakerSegmentResult> {
    const pass: SpeakerSegmentResult = { shouldDiscard: false, decision: 'pass', reason: 'default', score: 0, hasScore: false };
    try {
      if (!this.enabled || this.config.mode === 'off' || this.unavailableReason !== undefined) return pass;

      const gate = this.getOrCreateGate(sessionId);
      const embedding = await this.engine.embed(pcm16);
      const result = gate.gate.decide(embedding, durationSec, /* allowEnroll */ true);
      const shouldDiscard = isHardReject(result);
      this.ctx.traceLog?.append(
        'speakerLock.decide',
        `[${sessionId.slice(0, 8)}] ${result.decision}(${result.reason}) score=${result.hasScore ? result.score.toFixed(3) : 'n/a'} dur=${durationSec.toFixed(1)}s enrolled=${result.enrolledSec.toFixed(1)}s${shouldDiscard ? ' → DISCARD' : ''}`,
      );
      return { shouldDiscard, decision: result.decision, reason: result.reason, score: result.score, hasScore: result.hasScore };
    } catch {
      return pass; // 旁路纪律
    }
  }

  /** 语音会话开始（recording 建会话态时调用）：有会话时模型下载限速。 */
  noteSessionActive(sessionId: string): void {
    this.liveSessions.add(sessionId);
  }

  /** 会话结束时清理 gate（释放内存；由 recording.endSession 调用）。 */
  endSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.liveSessions.delete(sessionId);
  }

  /** 注入账号级声纹到某会话门（注入后冻结、立即可信、不被首句隐式注册覆盖）。 */
  seedUserVoiceprint(sessionId: string, centroid: Float32Array, enrolledSec: number): void {
    this.getOrCreateGate(sessionId).gate.seed(centroid, enrolledSec);
  }

  /**
   * 前台实时门控（交互桥 feedCerebellum 喂 O5 前逐片调用）：同步返回本片 forward / suppress，绝不阻塞音频时钟。
   * 内部按能量切话段、积够一窗（earlyScoreSec）即异步打分（embed + gate.decide，allowEnroll=false 不污染中心向量），
   * 判为非主人（硬拒绝，仅 enforce 模式会出）后本话段后续片 suppress，交互桥据此换等长静音喂 O5。
   * 旁路纪律：不在门控 / 判定未回 / 任何异常 → forward，绝不吞用户音频时钟。
   */
  foregroundDecision(sessionId: string, pcm16: Uint8Array): ForegroundAction {
    try {
      if (!this.gating) return 'forward';
      const sg = this.getOrCreateGate(sessionId);
      if (sg.fg === undefined) sg.fg = new ForegroundSpeakerGate({ earlyScoreBytes: sg.gate.earlyScoreBytes });
      const chunk = Buffer.from(pcm16); // 拷贝一份自有内存：滚动窗会持有到下次打分
      const voiced = this.isChunkVoiced(chunk);
      const { action, decision } = sg.fg.observe(chunk, voiced, chunk.length);
      if (decision !== undefined) this.runForegroundDecision(sg, decision);
      return action;
    } catch {
      return 'forward'; // 旁路纪律
    }
  }

  /** 异步打分前台门的一窗音频并回填（fire-and-forget；embed 失败 / 异常一律按放行回填）。 */
  private runForegroundDecision(sg: SessionGate, request: ForegroundDecisionRequest): void {
    const fg = sg.fg;
    if (fg === undefined) return;
    this.engine
      .embed(request.pcm)
      .then((embedding) => {
        const result = sg.gate.decide(embedding, request.durationSec, /* allowEnroll */ false);
        const hardReject = isHardReject(result);
        if (hardReject) {
          this.ctx.traceLog?.append(
            'speakerLock.foreground',
            `前台实时门压制非主人声音（score=${result.hasScore ? result.score.toFixed(3) : 'n/a'} dur=${request.durationSec.toFixed(1)}s）`,
          );
        }
        fg.resolve(request.gen, hardReject);
      })
      .catch(() => fg.resolve(request.gen, false));
  }

  /** 本片是否有声（20ms 窗 RMS，与交互桥上行 VAD 同口径；对不齐按有声，宁放勿吞）。 */
  private isChunkVoiced(pcm: Buffer): boolean {
    if (pcm.length % PCM16_BYTES_PER_SAMPLE !== 0) return true;
    const windowBytes = (INPUT_SAMPLE_RATE * PCM16_BYTES_PER_SAMPLE) / 50;
    for (let offset = 0; offset < pcm.length; offset += windowBytes) {
      if (pcm16RmsDb(pcm.subarray(offset, offset + windowBytes)) >= SPEAKER_LOCK_FOREGROUND_VOICE_RMS_DB) return true;
    }
    return false;
  }

  /**
   * 录入账号级声纹：从一段 PCM16（s16le 16kHz mono）提取嵌入、持久化、并立即种入所有在跑会话门。
   * 录完后所有新会话一建门即冻结为主人（开场即可信）。模型未就绪 / 音频太短 / 提取失败抛错（文案由路由透出）。
   */
  async enrollVoiceprint(pcm16: Uint8Array, durationSec: number): Promise<SpeakerLockStatus> {
    if (!(durationSec >= SPEAKER_LOCK_ENROLL_MIN_SEC)) {
      throw new Error(`录音太短（需至少 ${SPEAKER_LOCK_ENROLL_MIN_SEC} 秒，收到 ${durationSec.toFixed(1)} 秒），请多说几句再录`);
    }
    const dir = this.modelDir();
    if (!this.models.installed(dir)) {
      throw new Error('声纹模型未就绪：请先在模型卡下载 / 修复模型，再录入声纹');
    }
    // 确保引擎按当前模型就位（mode=off 时 refreshEngine 卸过 worker——录入临时拉起，录完 refreshEngine 复位）
    this.engine.configure(this.models.filePath(dir), this.config.numThreads, this.models.file.sha256);
    let embedding: Float32Array | null;
    try {
      embedding = await this.engine.embed(Buffer.from(pcm16));
    } finally {
      this.refreshEngine(); // 恢复到当前配置应有的引擎状态（mode=off → 卸回去，不白占内存）
    }
    if (embedding === null || embedding.length === 0) {
      throw new Error('声纹提取失败：模型未就绪或音频无效，请重试');
    }
    const vp: StoredVoiceprint = {
      centroid: l2Normalize(new Float32Array(embedding)),
      enrolledSec: durationSec,
      dim: embedding.length,
      updatedAt: Date.now(),
    };
    await this.saveEnrollment(vp); // 先落盘：写失败即抛错、不进内存，避免「报成功却不持久」
    this.userVoiceprint = vp;
    for (const sessionId of this.sessions.keys()) this.seedUserVoiceprint(sessionId, vp.centroid, vp.enrolledSec);
    this.ctx.traceLog?.append('speakerLock.voiceprint', `已录入账号级声纹（${embedding.length} 维，${durationSec.toFixed(1)}s）：${this.enrollmentPath}`);
    return this.status();
  }

  /** 清除账号级声纹：删持久化文件、清内存、从在跑会话门撤下冻结向量。 */
  clearVoiceprint(): SpeakerLockStatus {
    this.userVoiceprint = undefined;
    try {
      fs.rmSync(this.enrollmentPath, { force: true });
    } catch {
      // 删文件失败不致命：内存已清，下次启动按未录入
    }
    for (const sg of this.sessions.values()) sg.gate.clearUserVoiceprint();
    this.ctx.traceLog?.append('speakerLock.voiceprint', '已清除账号级声纹');
    return this.status();
  }

  /** 启动时从 enrollmentPath 读账号声纹进内存（读不到 / 解析失败 → 无，按未录入）。 */
  private loadEnrollment(): void {
    try {
      const raw = fs.readFileSync(this.enrollmentPath, 'utf8');
      const json = JSON.parse(raw) as { centroid?: unknown; enrolledSec?: unknown; dim?: unknown; updatedAt?: unknown };
      if (!Array.isArray(json.centroid) || json.centroid.length === 0) return;
      const centroid = Float32Array.from(json.centroid as number[], (v) => Number(v));
      if (centroid.some((v) => !Number.isFinite(v))) return;
      const dim = typeof json.dim === 'number' ? json.dim : centroid.length;
      const enrolledSec = typeof json.enrolledSec === 'number' ? json.enrolledSec : 0;
      const updatedAt = typeof json.updatedAt === 'number' ? json.updatedAt : 0;
      this.userVoiceprint = { centroid: l2Normalize(centroid), enrolledSec, dim, updatedAt };
    } catch {
      // 文件不存在 / 坏了：按未录入
    }
  }

  /** 原子写入账号声纹到 enrollmentPath（写失败抛错，让录入如实报失败）。 */
  private async saveEnrollment(vp: StoredVoiceprint): Promise<void> {
    await fs.promises.mkdir(path.dirname(this.enrollmentPath), { recursive: true });
    const payload = JSON.stringify({
      version: 1,
      modelId: SPEAKER_LOCK_MODEL.id,
      dim: vp.dim,
      enrolledSec: vp.enrolledSec,
      updatedAt: vp.updatedAt,
      centroid: Array.from(vp.centroid),
    });
    const tmp = `${this.enrollmentPath}.tmp`;
    await fs.promises.writeFile(tmp, payload, 'utf8');
    await fs.promises.rename(tmp, this.enrollmentPath);
  }

  status(): SpeakerLockStatus {
    const dir = this.modelDir();
    const file = this.models.file;
    const modelPath = this.models.filePath(dir);
    const state = this.models.state(dir);
    const fileBytes = this.models.fileBytes(dir);
    const engine = this.engine.status();
    const effective = this.gating;
    const unavailable = effective ? undefined : (this.unavailableReason ?? `声纹引擎加载失败：${engine.detail ?? '未知原因'}`);
    return {
      enabled: this.enabled,
      mode: this.config.mode,
      effective,
      ...(unavailable !== undefined ? { unavailable } : {}),
      model: {
        id: SPEAKER_LOCK_MODEL.id,
        label: SPEAKER_LOCK_MODEL.label,
        sizeBytes: file.size,
        dim: SPEAKER_LOCK_MODEL.dim,
        sampleRateHz: SPEAKER_LOCK_MODEL.sampleRateHz,
        language: SPEAKER_LOCK_MODEL.language,
        path: modelPath,
        modelsDir: this.modelsDirRoot(),
        customDir: this.customDir(),
        state,
        ...(fileBytes !== undefined ? { fileBytes } : {}),
        download: this.models.downloadState(dir),
      },
      modelPath,
      modelInstalled: state === 'installed',
      engine,
      voiceprint: {
        enrolled: this.userVoiceprint !== undefined,
        enrolledSec: this.userVoiceprint?.enrolledSec ?? 0,
        dim: this.userVoiceprint?.dim ?? 0,
        updatedAt: this.userVoiceprint?.updatedAt ?? 0,
      },
      activeSessions: this.sessions.size,
      autoDownload: this.autoDownloadEnabled,
    };
  }

  /**
   * 用户点「下载 / 重试 / 重新下载」：幂等（已有下载在跑直接返回当前状态）；已就绪且不 force 也直接返回。
   * 解除「本次运行不再自动下载」。自定义模型目录抛错（文件由用户自己管）。
   */
  downloadModel(options: { force?: boolean } = {}): SpeakerLockStatus {
    if (this.customDir()) throw new Error(this.customDirNotice('下载'));
    this.autoBlocked = false;
    this.autoTaskRunning = false;
    const dir = this.modelDir();
    if (!this.models.downloading && (options.force === true || !this.models.installed(dir))) {
      this.ctx.traceLog?.append('speakerLock.model', `开始下载声纹模型（用户点击${options.force === true ? '，重新下载' : ''}）：${this.models.filePath(dir)}`);
      // 文件要被替换：先把 worker 撤下来（下载完 onModelChanged 会按新文件重载）
      if (options.force === true) this.engine.unload();
      this.models.download(dir, options);
      this.refreshEngine();
    }
    return this.status();
  }

  /** 删除自动目录下的模型：先取消在途下载、撤下 worker；本次运行里不再自动下回来。自定义模型目录抛错、不删。 */
  async deleteModel(): Promise<SpeakerLockStatus> {
    if (this.customDir()) throw new Error(this.customDirNotice('删除'));
    this.autoBlocked = true;
    this.autoTaskRunning = false;
    this.deleting = true;
    try {
      this.refreshEngine();
      await this.models.remove(this.modelDir());
      this.ctx.traceLog?.append('speakerLock.model', `已删除声纹模型（用户操作）：${this.models.filePath(this.modelDir())}`);
    } finally {
      this.deleting = false;
      this.refreshEngine();
    }
    return this.status();
  }

  /** SpeakerLockGateway 实现（admin-server 挂路由 / 体检用）。 */
  get gateway(): SpeakerLockGateway {
    return {
      status: () => this.status(),
      downloadModel: (options) => this.downloadModel(options),
      deleteModel: () => this.deleteModel(),
      enrollVoiceprint: (pcm16, durationSec) => this.enrollVoiceprint(pcm16, durationSec),
      clearVoiceprint: () => this.clearVoiceprint(),
    };
  }

  private getOrCreateGate(sessionId: string): SessionGate {
    let sg = this.sessions.get(sessionId);
    if (sg === undefined) {
      const { mode, acceptThreshold, rejectThreshold, trustEnrollSec, earlyScoreSec } = this.config;
      sg = { gate: new SpeakerGate({ mode, acceptThreshold, rejectThreshold, trustEnrollSec, earlyScoreSec }) };
      // 账号级声纹就位（维度匹配当前模型）：一建门即冻结为主人，开场即可信、跳过首句隐式注册的预热期
      const vp = this.usableVoiceprint();
      if (vp !== undefined) sg.gate.seed(vp.centroid, vp.enrolledSec);
      this.sessions.set(sessionId, sg);
    }
    return sg;
  }

  /** 账号级声纹可用（已录入且维度匹配当前模型）时返回它，否则 undefined（旧维度视为失效、不种入）。 */
  private usableVoiceprint(): StoredVoiceprint | undefined {
    const vp = this.userVoiceprint;
    return vp !== undefined && vp.dim === SPEAKER_LOCK_MODEL.dim ? vp : undefined;
  }

  /** 用户配置了自定义模型目录。 */
  private customDir(): boolean {
    return this.config.modelsDir.trim() !== '';
  }

  /** 模型目录根：自定义 = modelsDir；自动 = <数据根>/models/speaker。 */
  private modelsDirRoot(): string {
    const configured = this.config.modelsDir.trim();
    return configured !== '' ? configured : this.modelsRoot;
  }

  /** 模型所在目录（<模型目录根>/<模型名>）。 */
  private modelDir(): string {
    return path.join(this.modelsDirRoot(), SPEAKER_LOCK_MODEL_DIR);
  }

  private customDirNotice(action: string): string {
    return `模型目录是自定义的（${this.modelsDirRoot()}）：自定义目录里的模型文件由你自己管理，界面不能${action}。要${action}请手动处理 ${this.models.filePath(this.modelDir())}，或把「模型目录」清空改用自动目录`;
  }

  /** 现在「该有模型」：插件启用 + mode≠off + 自动目录（自定义目录不自动下载）。 */
  private wantsModel(): boolean {
    return this.enabled && this.config.mode !== 'off' && !this.customDir();
  }

  /** 自动下载：进程级开着、本次运行没被挡、该有模型、模型缺失（或体积不符）、没在下 → 后台下一次。 */
  private maybeAutoDownload(trigger: 'startup' | 'config'): void {
    try {
      if (!this.autoDownloadEnabled || this.disposed || this.autoBlocked || this.deleting || !this.wantsModel()) return;
      const dir = this.modelDir();
      if (this.models.installed(dir) || this.models.downloading) return;
      this.ctx.traceLog?.append(
        'speakerLock.model',
        `声纹锁已开启（${this.config.mode}）但模型缺失，自动下载约 ${Math.round(this.models.file.size / 1024 / 1024)}MB（${trigger === 'startup' ? '启动时' : '模式切换'}）：${this.models.filePath(dir)}`,
      );
      this.autoTaskRunning = true;
      this.models.download(dir);
      this.refreshEngine();
    } catch (error) {
      this.ctx.traceLog?.append('speakerLock.model', `声纹模型自动下载没能开始：${String(error)}`);
    }
  }

  /** 下载结束（成功 / 失败）或删除后：自动下载失败 → 本次运行不再自动下；成功 → worker 按新文件重载；重新装配引擎。 */
  private onModelChanged(): void {
    if (this.disposed) return;
    const installed = this.models.installed(this.modelDir());
    if (this.autoTaskRunning) {
      this.autoTaskRunning = false;
      if (!installed && !this.deleting) this.autoBlocked = true;
    }
    if (installed && !this.deleting) this.engine.reload();
    this.refreshEngine();
  }

  /** 按当前配置与模型文件装配引擎；不可用时记原因并卸下 worker。 */
  private refreshEngine(): void {
    try {
      const config = this.config;
      const previous = this.unavailableReason;
      if (!this.enabled || config.mode === 'off') {
        this.unavailableReason = this.enabled ? '声纹锁模式为 off' : this.disabledNotice();
        this.engine.unload();
        return;
      }
      const dir = this.modelDir();
      const modelPath = this.models.filePath(dir);
      const expected = this.models.file.size;
      const size = this.models.fileBytes(dir);
      const mb = Math.round(expected / 1024 / 1024);
      if (this.deleting) {
        this.unavailableReason = `正在删除 CAM++ 模型：${modelPath}`;
      } else if (this.models.state(dir) === 'downloading') {
        this.unavailableReason = `CAM++ 模型下载中（约 ${mb}MB）：${modelPath}`;
      } else if (size === undefined) {
        const how = this.customDir() ? '模型目录是自定义的，请自行放置模型文件' : '可在「设置 › 权限与安全 › 声纹锁」的模型卡下载';
        this.unavailableReason = `CAM++ 模型不存在：${modelPath}（约 ${mb}MB，${how}）`;
      } else if (size !== expected) {
        this.unavailableReason = `CAM++ 模型体积不符（${size} ≠ ${expected} 字节，可能下载不完整）：${modelPath}`;
      } else {
        this.unavailableReason = undefined;
      }
      if (this.unavailableReason !== undefined) {
        if (previous !== this.unavailableReason) this.ctx.traceLog?.append('speakerLock.config', `声纹锁降级为不拦截：${this.unavailableReason}`);
        this.engine.unload();
        return;
      }
      if (previous !== undefined && previous !== '声纹锁未装配') this.ctx.traceLog?.append('speakerLock.config', `声纹锁模型就绪，开始${config.mode === 'enforce' ? '拦截' : '只观察打分'}：${modelPath}`);
      this.engine.configure(modelPath, config.numThreads, this.models.file.sha256);
    } catch (error) {
      this.unavailableReason = `声纹锁装配失败：${String(error)}`;
      this.ctx.traceLog?.append('speakerLock.config', this.unavailableReason);
    }
  }
}

/** admin-server 用的工厂：从 SpeakerLockCenter 实例创建 gateway（插件缺席 → undefined，路由回 503）。 */
export function createSpeakerLockGateway(center: SpeakerLockCenter | undefined): SpeakerLockGateway | undefined {
  return center?.gateway;
}

export const name = 'speaker-lock';
export const inject = {
  configCenter: { required: true },
  configRegistry: { required: true },
  traceLog: { required: false },
};

export function apply(ctx: Context, config: SpeakerLockPluginConfig = {}): void {
  ctx.provide('speakerLock', new SpeakerLockCenter(ctx, config));
}
