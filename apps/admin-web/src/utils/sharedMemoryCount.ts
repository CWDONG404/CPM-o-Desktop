/**
 * 开始页「会话选项 › 记忆空间」里共同记忆有几条（pages/StartPage → components/start/StartOptionsPanel）。
 *
 * 数据源是 GET /memory 的 l2：core plugins/memory 的 MEMORY_OVERVIEW_L2_LIMIT 只回当前命名空间最近这么多条，
 * 回满了就只知道「至少这么多」，没回满才是确切条数（与 admin-server 仪表盘 memoryL2AtLeast 同一口径）。
 * l2 来自 core 当前命名空间（memory.namespace 配置）；它不是共同记忆（default）时不给条数，免得把别的空间的数写到共同记忆头上。
 */
import type { Messages } from '../i18n/messages';
import type { MemoryOverview } from '../types/api';
import { SHARED_MEMORY_NAMESPACE } from '../store/sessionPrefs';

/** GET /memory 的 l2 条数上限（镜像 core plugins/memory MEMORY_OVERVIEW_L2_LIMIT）。 */
export const MEMORY_OVERVIEW_L2_LIMIT = 100;

export type SharedMemoryCount = { kind: 'exact'; count: number } | { kind: 'atLeast'; count: number };

/** 记忆总览 → 共同记忆条数；接口还没回来 / 当前命名空间不是共同记忆时 undefined（下拉只写「共同记忆」）。 */
export function sharedMemoryCount(overview: Pick<MemoryOverview, 'l2' | 'indexHealth'> | undefined): SharedMemoryCount | undefined {
  if (overview === undefined) return undefined;
  if (overview.indexHealth !== undefined && overview.indexHealth.namespace !== SHARED_MEMORY_NAMESPACE) return undefined;
  const count = overview.l2.length;
  return count >= MEMORY_OVERVIEW_L2_LIMIT ? { kind: 'atLeast', count } : { kind: 'exact', count };
}

/** 下拉里共同记忆那一项的文字：没数 → 「共同记忆」；0 → 「暂无」；确切 → 「N 条」；回满 → 「N+ 条」。 */
export function sharedMemoryLabel(words: Messages['start']['options'], count: SharedMemoryCount | undefined): string {
  if (count === undefined) return words.sharedMemory;
  if (count.kind === 'atLeast') return words.sharedMemoryAtLeast(count.count);
  return count.count === 0 ? words.sharedMemoryEmpty : words.sharedMemoryWithCount(count.count);
}
