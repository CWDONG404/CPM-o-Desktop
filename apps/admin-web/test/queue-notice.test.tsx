/**
 * 网关排队提示与「取消排队」（对话页状态条 LinkStatusBar / 会话舱 QueueDockLine / hooks/useQueueCancel）：
 * - 一句话带网关给的位置 / 队列长度 / 预计等待，说明行带排队编号；对话页只显示问题的状态条（problemsOnly）排队时也渲染；
 * - 「取消排队」= 结束这次会话（store.disconnect：先发 session.end 再断开，断开顺序见 end-session.test.ts）；
 *   会话切换中排的队（rotation cutting）/ 有后台任务在跑时照样显示进度，但不给这个快捷入口；
 * - 排队结束：转「准备中」时状态条换成「模型准备中…」（0.2.29 起这一档也显示，见 link-status-preparing.test.tsx），已就绪后才不占位；
 * - 本仓前端测试没有 DOM：整组件静态渲染看标记，纯视图直接调函数拿元素树点按钮，hook 用探针组件在静态渲染里取返回值。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button } from 'antd';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegationUpdateMessage, SessionStateMessage } from '@cpmo/protocol';

// 本仓前端测试没有 DOM：store 载入时就碰 window——先摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
});

import { LinkQueueNoticeView, LinkStatusBar } from '../src/components/workspace/LinkStatusBar';
import { QueueDockLineView } from '../src/components/session/QueueDockLine';
import { useQueueCancel } from '../src/hooks/useVoiceLink';
import { useInteractionSessionStore, type InteractionSessionState } from '../src/store/interactionSession';
import type { RotationView } from '../src/store/rotation';
import type { VoiceLinkInfo } from '../src/store/voiceLink';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { seedStore } from './helpers/ssrStore';

const ENDPOINT = 'wss://model.invalid/v1/realtime';
const zh = getMessages('zh-CN').shell.linkStatus;

/** 网关排队中的 session.state（字段形状照 core 交互桥下发：WS 连上即 active，排队进度另报）。 */
function queuedState(extra: Partial<SessionStateMessage> = {}): SessionStateMessage {
  return {
    type: 'session.state',
    active: true,
    muted: false,
    sessionId: 'sess-queue',
    startedAt: 1_000,
    backendPhase: 'queued',
    queuePosition: 2,
    queueLength: 3,
    queueEstimatedWaitSeconds: 42.5,
    queueTicketId: 'q_befaa6ff4f44',
    ...extra,
  };
}

const QUEUED_LINK: VoiceLinkInfo = {
  state: 'connecting',
  endpointConfigured: true,
  target: ENDPOINT,
  phase: 'queued',
  queuePosition: 2,
  queueLength: 3,
  queueEstimatedWaitSeconds: 42.5,
  queueTicketId: 'q_befaa6ff4f44',
};

const CUTTING: RotationView = { phase: 'cutting', generation: 2, ratio: 0.9, blocking: true, ts: 1 };
const RUNNING: DelegationUpdateMessage = { type: 'delegation.update', delegationId: 'd1', status: 'running', summary: '查天气', ts: 1 };

const disconnect = vi.fn();

function seed(partial: Partial<InteractionSessionState>): void {
  seedStore(useInteractionSessionStore, { status: 'connected', session: queuedState(), delegations: [], rotation: null, disconnect, ...partial });
}

/** 整组件静态渲染（配置读到：端点已填）。 */
function renderBar(props: React.ComponentProps<typeof LinkStatusBar> = { problemsOnly: true }): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'o5-adapter'], {
    namespace: 'o5-adapter',
    label: '语音模型',
    fields: [
      { key: 'backendWsUrl', value: ENDPOINT },
      { key: 'dialect', value: 'semantic-v5' },
    ],
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <LinkStatusBar {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 探针：静态渲染里跑一次 hook，取它的返回值。 */
function probeQueueCancel(link: VoiceLinkInfo): ReturnType<typeof useQueueCancel> {
  let result: ReturnType<typeof useQueueCancel> | undefined;
  function Probe() {
    result = useQueueCancel(link);
    return null;
  }
  renderToStaticMarkup(<Probe />);
  if (result === undefined) throw new Error('probe did not render');
  return result;
}

/** 元素树里按谓词找（只展开宿主元素 / props 里的 children，不渲染组件内部）。 */
function find(node: ReactNode, predicate: (element: ReactElement) => boolean): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, predicate);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  return find((node.props as { children?: ReactNode }).children, predicate);
}

beforeEach(() => {
  // 措辞按基准语言断言：纯函数读当前语言、组件静态渲染读初始语言（node 环境系统语言解析成 en），两边都钉住
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  disconnect.mockClear();
  seed({});
});

describe('对话页状态条（LinkStatusBar）', () => {
  it('只显示问题的对话页（problemsOnly）排队时也渲染：一句话带位置 / 人数 / 预计，说明带编号，有「取消排队」、没有「重试」', () => {
    const html = renderBar();
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain('role="alert"');
    expect(html).toContain('排队中（第 2 位，共 3 人，预计约 43 秒）');
    expect(html).toContain(zh.queueHint);
    expect(html).toContain('排队编号：q_befaa6ff4f44');
    expect(html).toContain(`>${zh.cancelQueue}</span>`);
    expect(html).not.toContain('重试');
  });

  it('网关没给的项不写：只有位置时一句「排队中（第 1 位）」，没编号就没有编号行', () => {
    seed({ session: queuedState({ queuePosition: 1, queueLength: undefined, queueEstimatedWaitSeconds: undefined, queueTicketId: undefined }) });
    const html = renderBar();
    expect(html).toContain('排队中（第 1 位）');
    expect(html).not.toContain('排队编号');
  });

  it('会话切换中排的队 / 有后台任务在跑：照样显示排队进度，但不给「取消排队」（结束会话走语音栏）', () => {
    seed({ rotation: CUTTING });
    const rotating = renderBar();
    expect(rotating).toContain('排队中（第 2 位，共 3 人，预计约 43 秒）');
    expect(rotating).not.toContain(zh.cancelQueue);
    seed({ delegations: [RUNNING] });
    expect(renderBar()).not.toContain(zh.cancelQueue);
  });

  it('排队结束：准备中换成「模型准备中…」，已就绪才不占位', () => {
    seed({ session: queuedState({ backendPhase: 'preparing' }) });
    const preparing = renderBar();
    expect(preparing).toContain('data-model-preparing');
    expect(preparing).not.toContain(zh.cancelQueue);
    seed({ session: queuedState({ backendPhase: 'ready' }) });
    expect(renderBar()).toBe('');
  });

  it('LinkQueueNoticeView：点「取消排队」调 onCancel；不给 onCancel 就没有按钮', () => {
    const onCancel = vi.fn();
    const notice = LinkQueueNoticeView({ link: QUEUED_LINK, words: zh, onCancel });
    const action = (notice.props as { action?: ReactElement<{ onClick: () => void }> }).action;
    expect(action?.type).toBe(Button);
    action!.props.onClick();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect((LinkQueueNoticeView({ link: QUEUED_LINK, words: zh }).props as { action?: unknown }).action).toBeUndefined();
    expect(renderToStaticMarkup(<LinkQueueNoticeView link={QUEUED_LINK} words={zh} />)).not.toContain(zh.cancelQueue);
  });
});

describe('会话舱排队行（QueueDockLineView）', () => {
  it('排队中：一行进度（悬停标题多带编号）+「取消排队」，点了调 onCancel', () => {
    const onCancel = vi.fn();
    const html = renderToStaticMarkup(<QueueDockLineView link={QUEUED_LINK} words={zh} onCancel={onCancel} />);
    expect(html).toContain('role="status"');
    expect(html).toContain('>排队中（第 2 位，共 3 人，预计约 43 秒）</span>');
    expect(html).toContain('title="排队中（第 2 位，共 3 人，预计约 43 秒） · 排队编号：q_befaa6ff4f44"');
    const line = QueueDockLineView({ link: QUEUED_LINK, words: zh, onCancel });
    const button = find(line, (element) => element.type === Button) as ReactElement<{ onClick: () => void }> | undefined;
    expect(button).toBeDefined();
    button!.props.onClick();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('不给 onCancel 没有按钮；不在排队（准备中 / 已连接）整行不渲染', () => {
    expect(renderToStaticMarkup(<QueueDockLineView link={QUEUED_LINK} words={zh} />)).not.toContain(zh.cancelQueue);
    expect(QueueDockLineView({ link: { ...QUEUED_LINK, phase: 'preparing' }, words: zh })).toBeNull();
    expect(QueueDockLineView({ link: { state: 'connected', endpointConfigured: true, target: ENDPOINT }, words: zh })).toBeNull();
  });
});

describe('useQueueCancel', () => {
  it('取消 = 结束这次会话（store.disconnect，不带保留后台）', () => {
    const result = probeQueueCancel(QUEUED_LINK);
    expect(result.cancelable).toBe(true);
    result.cancel();
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledWith();
  });

  it('会话切换中（rotation cutting）/ 有在跑的后台任务 / 不在排队：不可用', () => {
    seed({ rotation: CUTTING });
    expect(probeQueueCancel(QUEUED_LINK).cancelable).toBe(false);
    seed({ delegations: [RUNNING] });
    expect(probeQueueCancel(QUEUED_LINK).cancelable).toBe(false);
    // 已停止中的委派不算「在跑」（与结束弹窗同口径）
    seed({ delegations: [{ ...RUNNING, status: 'cancelling' }] });
    expect(probeQueueCancel(QUEUED_LINK).cancelable).toBe(true);
    seed({});
    expect(probeQueueCancel({ ...QUEUED_LINK, phase: 'preparing' }).cancelable).toBe(false);
  });
});
