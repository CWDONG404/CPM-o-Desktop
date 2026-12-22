/**
 * 跟随态的渲染风暴回归（桌宠持有会话时主面板卡顿；契约 docs/desktop-pet.md §8）：
 * 跟随游标 seq 每帧都变——它曾经放在响应式的 store.followed 里，applyFollowedFrame 每帧（哪怕 reducer 回 null）都
 * set 一个新的 followed 对象，整体订阅 followed 的对话页 / 侧栏（useSidebarLive）/ 链路状态（useVoiceLink）跟着每帧重渲染
 * （隔离栈实测：一帧不改视图的推送 ≈ 2100 次组件渲染 / 27 ms，dev 构建）。
 * 这里钉住：
 * - 不改视图的推送帧：store 零通知、followed 引用不变，但游标照样推进（重复帧仍被丢弃）；
 * - 只改时间轴的 unit.tick：useSidebarLive / useVoiceLink / 对话页的跟随判据都不重渲染；
 * - 帧带来新的 core 会话号：followed 换一次（侧栏排除项跟着更新），之后又稳定；
 * - 源码守卫：src/ 里没有组件整体订阅 `state.followed`（只许用窄 selector）。
 * 本仓前端测试没有 DOM：react-dom/client 渲到一个最小假容器里（探针组件只跑 hook、渲染 null），act 同步冲刷。
 */
import React, { act } from 'react';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { InteractionFrameMessage } from '@cpmo/protocol';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  const storage = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  };
  Object.defineProperty(g, 'localStorage', { value: localStorage, configurable: true, writable: true });
  // react-dom/client 提交阶段只碰这几样（探针组件渲染 null，不建真节点）
  const fakeDocument = { activeElement: null, body: null, addEventListener: noop, removeEventListener: noop };
  g.document ??= fakeDocument;
  g.window ??= {
    location: { protocol: 'http:', host: '127.0.0.1:46173', hostname: '127.0.0.1', search: '' },
    localStorage,
    document: g.document,
    addEventListener: noop,
    removeEventListener: noop,
    setInterval: () => 1,
    clearInterval: noop,
    setTimeout: () => 1,
    clearTimeout: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    HTMLIFrameElement: class {},
  };
  g.IS_REACT_ACT_ENVIRONMENT = true;
});

import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  selectFollowedSessionId,
  selectFollowing,
  selectFollowingElsewhere,
  useInteractionSessionStore,
} from '../src/store/interactionSession';
import { useSidebarLive, type SidebarLive } from '../src/components/sidebar/useSidebarLive';
import { useVoiceLink } from '../src/hooks/useVoiceLink';

const WIRE = 'interaction-1700000000000-1';
const T0 = 1_700_000_000_000;

const renders = { sidebar: 0, voiceLink: 0, chatFollowing: 0 };
let sidebarLive: SidebarLive | null = null;

function SidebarProbe(): null {
  renders.sidebar += 1;
  sidebarLive = useSidebarLive();
  return null;
}

function VoiceLinkProbe(): null {
  renders.voiceLink += 1;
  useVoiceLink();
  return null;
}

/** 对话页的跟随判据（ChatPage 用的就是这一个 selector：横幅 / 「新会话」禁用 / 链路状态条）。 */
function ChatFollowingProbe(): null {
  renders.chatFollowing += 1;
  useInteractionSessionStore(selectFollowingElsewhere);
  return null;
}

const container = {
  nodeType: 1,
  nodeName: 'DIV',
  tagName: 'DIV',
  ownerDocument: (globalThis as unknown as { document: object }).document,
  addEventListener: (): void => undefined,
  removeEventListener: (): void => undefined,
};

let root: Root;
let seq = 100;
const frame = (body: Record<string, unknown>, sessionId = 'core-pet'): InteractionFrameMessage =>
  ({ wireSessionId: WIRE, sessionId, seq: ++seq, frame: body }) as unknown as InteractionFrameMessage;
const push = (data: InteractionFrameMessage): void => {
  act(() => useInteractionSessionStore.getState().applyObservedFrame(data));
};
const snapshot = (): typeof renders => ({ ...renders });

beforeAll(() => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY, enabled: false } } });
  client.setQueryData(['tasks'], []);
  // 跟随中：桌宠持有，本窗口 idle（与快照落地后同形；游标从 0 起，seq 101+ 的帧都算新帧）
  useInteractionSessionStore.setState({
    status: 'idle',
    session: { type: 'session.state', active: true, muted: false, sessionId: 'core-pet', startedAt: T0, title: '查天气' },
    transcript: [{ id: 1, role: 'assistant', text: '今天晴', ts: T0 + 1_000, turn: 1, closed: true }],
    units: [],
    delegations: [],
    hydrated: null,
    followed: { wireSessionId: WIRE, sessionId: 'core-pet', synced: true },
  });
  root = createRoot(container as unknown as Element);
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <SidebarProbe />
        <VoiceLinkProbe />
        <ChatFollowingProbe />
      </QueryClientProvider>,
    );
  });
});

afterAll(() => {
  act(() => root.unmount());
});

describe('跟随态：推送帧不引发订阅方重渲染', () => {
  it('挂载即是跟随态（侧栏「会话进行中（桌宠）」、历史排除这条）', () => {
    expect(useInteractionSessionStore.getState().followed).toEqual({ wireSessionId: WIRE, sessionId: 'core-pet', synced: true });
    expect(sidebarLive?.info?.kind).toBe('followed');
    expect(sidebarLive?.exclude).toEqual(['core-pet']);
    expect(renders.sidebar).toBeGreaterThan(0);
  });

  it('不改视图的帧：store 零通知、followed 引用不变、游标照样推进；三个探针零重渲染', () => {
    const followedBefore = useInteractionSessionStore.getState().followed;
    const before = snapshot();
    let notifications = 0;
    const unsubscribe = useInteractionSessionStore.subscribe(() => {
      notifications += 1;
    });
    // transcript.partial 撤掉一个不存在的临时字：reducer 回 null（视图不变）
    for (let i = 0; i < 50; i += 1) push(frame({ type: 'transcript.partial', role: 'user', utteranceId: 'utt-none', text: '', discard: true }));
    unsubscribe();
    expect(notifications).toBe(0);
    expect(useInteractionSessionStore.getState().followed).toBe(followedBefore);
    expect(useInteractionSessionStore.getState().followCursor()).toEqual({ wireSessionId: WIRE, sessionId: 'core-pet', synced: true, seq });
    expect(snapshot()).toEqual(before);
  });

  it('只改时间轴的 unit.tick：时间轴照常前进，侧栏 / 链路状态 / 对话页跟随判据不重渲染；重复帧仍丢弃', () => {
    const followedBefore = useInteractionSessionStore.getState().followed;
    const before = snapshot();
    for (let i = 0; i < 30; i += 1) push(frame({ type: 'unit.tick', unitIndex: i + 1, lane: 'listen', ts: T0 + (i + 1) * 1_000 }));
    expect(useInteractionSessionStore.getState().units).toHaveLength(30);
    expect(useInteractionSessionStore.getState().followed).toBe(followedBefore);
    expect(snapshot()).toEqual(before);
    // 重复 / 乱序旧帧：seq 不比游标新 → 丢弃（视图不动）
    const units = useInteractionSessionStore.getState().units;
    push({ wireSessionId: WIRE, sessionId: 'core-pet', seq: seq - 3, frame: { type: 'unit.tick', unitIndex: 99, lane: 'speak', ts: T0 } } as unknown as InteractionFrameMessage);
    expect(useInteractionSessionStore.getState().units).toBe(units);
  });

  it('帧带来新的 core 会话号：followed 换一次（侧栏排除项跟着变），之后又稳定', () => {
    const before = snapshot();
    push(frame({ type: 'unit.tick', unitIndex: 31, lane: 'listen', ts: T0 + 31_000 }, 'core-pet-2'));
    expect(useInteractionSessionStore.getState().followed).toEqual({ wireSessionId: WIRE, sessionId: 'core-pet-2', synced: true });
    expect(selectFollowedSessionId(useInteractionSessionStore.getState())).toBe('core-pet-2');
    expect(sidebarLive?.exclude).toEqual(['core-pet-2']);
    expect(renders.sidebar - before.sidebar).toBe(1);
    // 对话页 / 链路状态只看「在不在跟随」：会话号变了也不重渲染
    expect(renders.chatFollowing).toBe(before.chatFollowing);
    expect(renders.voiceLink).toBe(before.voiceLink);
    const settled = snapshot();
    for (let i = 0; i < 10; i += 1) push(frame({ type: 'unit.tick', unitIndex: 32 + i, lane: 'listen', ts: T0 + (32 + i) * 1_000 }, 'core-pet-2'));
    expect(snapshot()).toEqual(settled);
  });

  it('窄 selector 回原始值', () => {
    const state = useInteractionSessionStore.getState();
    expect(selectFollowing(state)).toBe(true);
    expect(selectFollowingElsewhere(state)).toBe(true);
    expect(selectFollowingElsewhere({ ...state, status: 'connected' })).toBe(false);
    expect(selectFollowing({ ...state, followed: null })).toBe(false);
    expect(selectFollowedSessionId({ ...state, followed: null })).toBeUndefined();
  });
});

describe('源码守卫', () => {
  it('src/ 里没有组件整体订阅 state.followed（会被每次换对象拖着重渲染；用 selectFollowing / selectFollowingElsewhere / selectFollowedSessionId）', () => {
    const srcDir = join(__dirname, '..', 'src');
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|tsx)$/.test(name) && /\(\s*state\s*\)\s*=>\s*state\.followed\s*\)/.test(readFileSync(path, 'utf8'))) offenders.push(path);
      }
    };
    walk(srcDir);
    expect(offenders).toEqual([]);
  });
});
