/**
 * 实时口播开播垫量的配置读取（store/interactionSession connect 用；会话开始时读一次，改设置下次开始会话生效）。
 *
 * 配置键在会话接入面（core interaction-bridge 的 interactionConfigSpec）：playbackPrerollEnabled（默认开）/ playbackPrerollMs（默认 500，50–3000）；
 * 设置 › 对话 › 会话接入里两行常用档，设置搜索「缓冲」「卡顿」也能搜到。播放器侧见 utils/audio.ts PcmPlayer（PcmPlayerOptions.prerollSec）。
 *
 * - 读法：queryClient.fetchQuery(['config','interaction'], fetchConfigNamespace)——与设置页 useConfig('interaction') 同一份缓存
 *   （useConfig 的 select 只做界面文案本地化，缓存里是原始描述）；
 * - 绝不挡开会话：调用方在拿麦克风之前就发起读取（与授权并行），创建播放器前最多再等 PLAYBACK_PREROLL_CONFIG_WAIT_MS；
 *   超时 / 失败 → 缓存里已有的值 → undefined（= 播放器缺省 PLAYBACK_PREROLL_SEC，500ms）。
 * - 本模块不依赖 utils/audio（缺省值由播放器自己兜：交互 store 的单测会整体替换 utils/audio）。
 */
import { fetchConfigNamespace } from '../api/admin';
import { queryClient } from '../queryClient';

/** 配置面与键名（与 core interactionConfigSpec 一致）。 */
export const PLAYBACK_PREROLL_NAMESPACE = 'interaction';
export const PLAYBACK_PREROLL_ENABLED_KEY = 'playbackPrerollEnabled';
export const PLAYBACK_PREROLL_MS_KEY = 'playbackPrerollMs';
/** 配置还没回来时，创建播放器前最多再等多久（ms）；读取与拿麦克风并行，通常一点都不用等。 */
export const PLAYBACK_PREROLL_CONFIG_WAIT_MS = 300;
/** 与 core 配置面的上限一致（服务端写入已校验；这里只防御脏值）。 */
const PLAYBACK_PREROLL_MAX_MS = 3_000;

const CONFIG_QUERY_KEY = ['config', PLAYBACK_PREROLL_NAMESPACE] as const;

/** 描述里某字段的当前值（描述没到 / 形状不对 → undefined）。 */
function fieldValue(descriptor: unknown, key: string): unknown {
  const fields = typeof descriptor === 'object' && descriptor !== null ? (descriptor as { fields?: unknown }).fields : undefined;
  if (!Array.isArray(fields)) return undefined;
  const field = fields.find((item): item is { key: string; value?: unknown } => typeof item === 'object' && item !== null && (item as { key?: unknown }).key === key);
  return field?.value;
}

/**
 * interaction 配置描述 → 开播垫量（秒）：开关明确关掉 = 0（收到就播）；开着 = playbackPrerollMs / 1000；
 * 描述没到、键不存在（旧服务端）、值不合法 → undefined（交给播放器缺省 PLAYBACK_PREROLL_SEC）。
 */
export function playbackPrerollSecOf(descriptor: unknown): number | undefined {
  if (fieldValue(descriptor, PLAYBACK_PREROLL_ENABLED_KEY) === false) return 0;
  const ms = fieldValue(descriptor, PLAYBACK_PREROLL_MS_KEY);
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  return Math.min(ms, PLAYBACK_PREROLL_MAX_MS) / 1000;
}

/** 发起读取（立即发请求）：成功给配置描述，失败给 undefined（不会 reject）。 */
export function readPlaybackPrerollConfig(): Promise<unknown> {
  return queryClient
    .fetchQuery({ queryKey: CONFIG_QUERY_KEY, queryFn: () => fetchConfigNamespace(PLAYBACK_PREROLL_NAMESPACE) })
    .catch(() => undefined);
}

/**
 * 等 readPlaybackPrerollConfig 的结果最多 waitMs，给出本次会话的开播垫量（秒）：
 * 超时 / 失败 → 缓存里已有的描述（设置页 / 上次会话读过的）→ undefined（播放器缺省）。不会 reject。
 */
export async function settlePlaybackPrerollSec(pending: Promise<unknown>, waitMs: number = PLAYBACK_PREROLL_CONFIG_WAIT_MS): Promise<number | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), waitMs);
  });
  try {
    const descriptor = await Promise.race([pending, timeout]);
    return playbackPrerollSecOf(descriptor ?? queryClient.getQueryData(CONFIG_QUERY_KEY));
  } finally {
    clearTimeout(timer);
  }
}
