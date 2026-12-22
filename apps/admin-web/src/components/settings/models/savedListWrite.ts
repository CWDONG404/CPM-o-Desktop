/**
 * 已保存模型列表（o5-adapter.savedEndpoints / brain.savedModels）的唯一写入口：先取最新、按 id 合并、同一命名空间串行。
 *
 * 为什么（12-01 排查「模型列表不好用」）：两个键是整数组覆盖写，原来编辑器保存 / 删除、记回配方、一键预设、首次迁移各拿各的快照
 * （渲染时的 entries、缓存里的 voice.data……）整份写回——并发或缓存陈旧时后写的把先写的覆盖掉，条目丢失、顺序回退；
 * parseSavedList 认不出的条目也会在下一次写入时被静默抹掉。现在一律：
 * 1. 进同一命名空间的串行队列（同一页面里两次写不会拿同一份旧快照）；
 * 2. queryClient.fetchQuery 强制重取配置面（staleTime 0，拿到的是写之前服务端的真值）；
 * 3. 在最新的原始数组上按 id 应用操作（upsert 原位替换 / 追加、remove、touch 记最近使用时间），认不出的项原样保留——
 *    只有过不了当前协议 schema 的项（核心按 schema 校验整个数组，有一项不过整次 PUT 被拒）才退而求其次：能解析就换成解析后的形态，
 *    解析不了才丢、并如实计数；
 * 4. 与运行键 / activeEntryId 同一次 PUT 写入（values 也按最新配置面现算：writableActivation 要看最新描述符）。
 * 列表只读（配置文件提供）或旧核心没有该键时只写 values，不碰列表。
 */
import { useState } from 'react';
import { useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { fetchConfigNamespace, updateConfigNamespace } from '../../../api/admin';
import { configQueryKey } from '../../../hooks/useConfig';
import type { ConfigNamespaceDescriptor } from '../../../types/api';
import {
  ACTIVE_ENTRY_KEY,
  ROLE_NAMESPACE,
  SAVED_LIST_KEY,
  activationWithActiveId,
  activeEntryIdOf,
  activeEntryOf,
  activeEntryWritable,
  parseSavedList,
  savedEntriesOf,
  savedListRaw,
  savedListState,
  storableSavedItem,
  type ModelRole,
  type SavedEntry,
} from './savedModels';

export type SavedListOp =
  /** 按 id 原位替换；没有则追加到末尾。 */
  | { kind: 'upsert'; entry: SavedEntry }
  | { kind: 'remove'; id: string }
  /** 记「最近使用」时间（条目不在了就什么都不做）。 */
  | { kind: 'touch'; id: string; at: number };

const idOf = (item: unknown): string | undefined => {
  if (typeof item !== 'object' || item === null) return undefined;
  const id = (item as { id?: unknown }).id;
  return typeof id === 'string' ? id : undefined;
};

export interface MergedSavedList {
  list: unknown[];
  /** 过不了协议 schema、也解析不了、只能丢掉的项数（留着核心会拒整个数组）。 */
  dropped: number;
}

/**
 * 纯函数：在最新的原始数组上按 id 应用操作。认不出（parseSavedList 不收）但能存（过协议 schema）的项原样保留、位置不变；
 * 存不了的项能解析就换成解析后的形态（如缺 provider 的老后台条目补上反推值），解析不了才丢弃并计数。
 */
export function mergeSavedList(role: ModelRole, raw: unknown, ops: readonly SavedListOp[]): MergedSavedList {
  let dropped = 0;
  let list: unknown[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    if (storableSavedItem(role, item)) {
      list.push(item);
      continue;
    }
    const [parsed] = parseSavedList(role, [item]);
    if (parsed !== undefined && storableSavedItem(role, parsed)) list.push(parsed);
    else dropped += 1;
  }
  for (const op of ops) {
    if (op.kind === 'upsert') {
      const index = list.findIndex((item) => idOf(item) === op.entry.id);
      list = index === -1 ? [...list, op.entry] : list.map((item, position) => (position === index ? op.entry : item));
    } else if (op.kind === 'remove') {
      list = list.filter((item) => idOf(item) !== op.id);
    } else {
      const index = list.findIndex((item) => idOf(item) === op.id);
      if (index !== -1) list = list.map((item, position) => (position === index ? { ...(item as Record<string, unknown>), lastUsedAt: op.at } : item));
    }
  }
  return { list, dropped };
}

/** 一次写入的计划：ops / values 都可以按最新配置面现算（函数形态）。 */
export interface SavedListPlan {
  ops?: readonly SavedListOp[] | ((fresh: ConfigNamespaceDescriptor) => readonly SavedListOp[]);
  /** 与列表同一次 PUT 写入的其它键（运行键 / activeEntryId）。 */
  values?: Record<string, unknown> | ((fresh: ConfigNamespaceDescriptor) => Record<string, unknown>);
}

export interface SavedListCommit {
  /** 写入之前取到的最新配置面（音频口径 / 推荐配方提示要按「使用之前」的运行键算，用它比用缓存准）。 */
  before: ConfigNamespaceDescriptor;
  /** 实际 PUT 的值（什么都不用写时为空对象、没有发请求）。 */
  written: Record<string, unknown>;
  dropped: number;
}

/** 同一命名空间的写入串行（模块级：同一页面里的列表、编辑器、开始页共用）。 */
const queues = new Map<string, Promise<unknown>>();

function enqueue<T>(namespace: string, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(namespace) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  queues.set(
    namespace,
    next.catch(() => undefined),
  );
  return next;
}

/** 写之前的计划求值（纯函数，单测用）：要 PUT 的值与丢弃数；什么都不用写时 written 为空对象。 */
export function resolveSavedListPlan(role: ModelRole, before: ConfigNamespaceDescriptor, plan: SavedListPlan): { written: Record<string, unknown>; dropped: number } {
  const ops = typeof plan.ops === 'function' ? plan.ops(before) : (plan.ops ?? []);
  const written: Record<string, unknown> = {};
  let dropped = 0;
  if (ops.length > 0 && savedListState(before, role) === 'editable') {
    const merged = mergeSavedList(role, savedListRaw(before, role), ops);
    written[SAVED_LIST_KEY[role]] = merged.list;
    dropped = merged.dropped;
  }
  Object.assign(written, typeof plan.values === 'function' ? plan.values(before) : (plan.values ?? {}));
  return { written, dropped };
}

/** 取最新 → 合并 → 一次 PUT → 让所有配置缓存失效重拉。失败原样抛出（调用方 toast）。 */
export function commitSavedList(queryClient: QueryClient, role: ModelRole, plan: SavedListPlan): Promise<SavedListCommit> {
  const namespace = ROLE_NAMESPACE[role];
  return enqueue(namespace, async () => {
    const before = await queryClient.fetchQuery({ queryKey: configQueryKey(namespace), queryFn: () => fetchConfigNamespace(namespace), staleTime: 0 });
    const { written, dropped } = resolveSavedListPlan(role, before, plan);
    if (Object.keys(written).length === 0) return { before, written, dropped };
    await updateConfigNamespace(namespace, written);
    await queryClient.invalidateQueries({ queryKey: ['config'] });
    return { before, written, dropped };
  });
}

/** commitSavedList 的 mutation 包装（isPending / 回调）。 */
export function useSavedListCommit(role: ModelRole) {
  const queryClient = useQueryClient();
  return useMutation({ mutationFn: (plan: SavedListPlan) => commitSavedList(queryClient, role, plan) });
}

/**
 * 「使用」一条已保存条目的写入计划：运行键（writableActivation 过滤）+ activeEntryId = 条目 id + 列表里该条 lastUsedAt = now，
 * 同一次 PUT。entry 可以是缓存里的那份（运行键按它写）；列表只在最新数组上按 id 改 lastUsedAt（换下来的那条记 now - 1）。
 * upsert = 条目本身也要写回（「保存并使用」、一键预设补齐了空缺）：upsert 它（带上 lastUsedAt）代替 touch。
 */
export function activationPlan(role: ModelRole, entry: SavedEntry, now: number, options: { upsert?: boolean } = {}): SavedListPlan {
  return {
    ops: (fresh) => {
      const ops: SavedListOp[] = [options.upsert === true ? { kind: 'upsert', entry: { ...entry, lastUsedAt: now } } : { kind: 'touch', id: entry.id, at: now }];
      // 换下来的那条一直用到此刻：记成 now - 1，排在新用的这条后面（不然老条目没有 lastUsedAt，会按更新时间掉到底）
      const previous = activeEntryOf(role, savedEntriesOf(fresh, role), fresh);
      if (previous !== undefined && previous.id !== entry.id) ops.push({ kind: 'touch', id: previous.id, at: now - 1 });
      return ops;
    },
    values: (fresh) => activationWithActiveId(role, entry, fresh),
  };
}

/** 删一条：从最新列表里按 id 去掉；它正好是 activeEntryId 记的那条时一并清空记录（运行键不动）。 */
export function removalPlan(id: string): SavedListPlan {
  return {
    ops: [{ kind: 'remove', id }],
    values: (fresh) => (activeEntryIdOf(fresh) === id && activeEntryWritable(fresh) ? { [ACTIVE_ENTRY_KEY]: '' } : {}),
  };
}

/**
 * 开始页 / 设置页共用：「使用」某条已保存条目。activate(entry) → SavedListCommit（before = 写之前的最新配置面，算提示用）；失败抛错。
 * pendingId = 正在「使用」的条目 id（按钮转圈用）。
 */
export function useSavedEntryActivation(role: ModelRole) {
  const queryClient = useQueryClient();
  const [pendingId, setPendingId] = useState<string>();
  const activate = async (entry: SavedEntry, options: { upsert?: boolean } = {}): Promise<SavedListCommit> => {
    setPendingId(entry.id);
    try {
      return await commitSavedList(queryClient, role, activationPlan(role, entry, Date.now(), options));
    } finally {
      setPendingId((current) => (current === entry.id ? undefined : current));
    }
  };
  return { activate, pendingId };
}
