/**
 * 本机转写模型「自动下载」的触发策略（AsrCenter 持有；真正的下载走 AsrModelStore → local-download.ts：
 * 多源回退 + 断点续传 + SHA256 + 磁盘余量检查，这里只决定什么时候开始）。
 *
 * 要下的前提：want() 给出的模型（= asr.enabled 开着 + 转写方式本机：生效的离线模型，asr.streaming 开着再加流式模型），
 * 每个模型各自判：不齐、没在下、没在删。触发点：
 * - startup：启动后延迟 delayMs（不跟启动抢 I/O；定时器 unref，不拦进程退出），一次；
 * - config：开关 / 方式 / 生效模型变了（用户动作）——立刻，不受冷却限制；
 * - session：会话开始时仍缺模型且距上次自动尝试已过 cooldownMs——开机时没网、后来连上的情形，冷却保证失败不刷屏；
 * 不下：进程级关掉（CPM_ASR_AUTO_DOWNLOAD=0：测试 / 导出配置的脚本）；用户本次运行里手动删掉的模型（删了马上又自动下回来
 * 很恼人；用户手动点下载、或改设置重新打开本机转写时解除）。下次启动若仍开着本机转写会重新下载——不想要就关掉语音转写。
 * 失败只由下载器在流水账记一条原因，界面显示失败原因与「重试」；不在这里重试。
 */
import type { AsrModelId } from '@cpmo/protocol';

export type AsrAutoDownloadTrigger = 'startup' | 'config' | 'session';

/** 启动后多久开始自动下载（ms）。 */
export const ASR_AUTO_DOWNLOAD_DELAY_MS = 3_000;
/** 会话开始时重试自动下载的冷却（ms）。 */
export const ASR_AUTO_DOWNLOAD_COOLDOWN_MS = 10 * 60_000;
/** 关掉自动下载的环境变量（值为 0 / false / off）。 */
export const ENV_ASR_AUTO_DOWNLOAD = 'CPM_ASR_AUTO_DOWNLOAD';

/** 进程级开关：环境变量没关就开。 */
export function autoDownloadAllowedByEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env[ENV_ASR_AUTO_DOWNLOAD] ?? '').trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(value);
}

export interface AsrAutoDownloaderOptions {
  /** 进程级开关。 */
  enabled: boolean;
  delayMs?: number;
  cooldownMs?: number;
  /** 现在应当就绪的模型（开关关着 / 外部方式 → 空数组；离线模型在前）。 */
  want: () => readonly AsrModelId[];
  /** 模型已齐备 / 正在下载或删除（这两种都不用触发）。 */
  installed: (id: AsrModelId) => boolean;
  busy: (id: AsrModelId) => boolean;
  /** 真正开始下载（AsrCenter：记流水账 + store.download + 刷新装配）。 */
  start: (id: AsrModelId, trigger: AsrAutoDownloadTrigger) => void;
  now?: () => number;
}

export class AsrAutoDownloader {
  private timer: NodeJS.Timeout | undefined;
  private readonly lastAttempt = new Map<AsrModelId, number>();
  private readonly userRemoved = new Set<AsrModelId>();
  private lastWanted: readonly AsrModelId[];
  private disposed = false;
  private readonly now: () => number;

  constructor(private readonly options: AsrAutoDownloaderOptions) {
    this.now = options.now ?? Date.now;
    this.lastWanted = this.safeWant();
  }

  get enabled(): boolean {
    return this.options.enabled;
  }

  /** 启动后延迟检查一次。 */
  scheduleStartup(): void {
    if (!this.options.enabled || this.disposed || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.check('startup');
    }, this.options.delayMs ?? ASR_AUTO_DOWNLOAD_DELAY_MS);
    this.timer.unref?.();
  }

  /** 配置变了：只有「该就绪的模型」变了（开关 / 方式 / 生效模型 / 流式开关）才算用户要它，立刻检查。 */
  onConfigChanged(): void {
    const wanted = this.safeWant();
    if (wanted.join('|') === this.lastWanted.join('|')) return;
    const added = wanted.filter((id) => !this.lastWanted.includes(id));
    this.lastWanted = wanted;
    for (const id of added) this.userRemoved.delete(id);
    this.check('config');
  }

  onSessionStart(): void {
    this.check('session');
  }

  /** 用户手动删了模型：本次运行里不再自动把它下回来。 */
  noteUserRemoved(id: AsrModelId): void {
    this.userRemoved.add(id);
  }

  /** 用户手动点了下载 / 重新下载：解除上面的约束。 */
  noteUserDownload(id: AsrModelId): void {
    this.userRemoved.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private check(trigger: AsrAutoDownloadTrigger): void {
    if (!this.options.enabled || this.disposed) return;
    for (const id of this.safeWant()) {
      if (this.userRemoved.has(id) || this.options.installed(id) || this.options.busy(id)) continue;
      const last = this.lastAttempt.get(id);
      if (trigger === 'session' && last !== undefined && this.now() - last < (this.options.cooldownMs ?? ASR_AUTO_DOWNLOAD_COOLDOWN_MS)) continue;
      this.lastAttempt.set(id, this.now());
      this.options.start(id, trigger);
    }
  }

  private safeWant(): readonly AsrModelId[] {
    try {
      return this.options.want();
    } catch {
      return [];
    }
  }
}
