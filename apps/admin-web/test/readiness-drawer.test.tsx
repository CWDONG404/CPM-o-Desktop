/**
 * 就绪中心（components/readiness）：
 * - readinessModel：体检全量项一项一行（顺序 / 标签 / off / 必需）；语音模型一行注当前链路，链路要人处理时至少按待处理、
 *   体检正常时落点换成链路给的；总状态（检查中 / 不可用 / 还差 N 项 / 待处理 / 就绪）；侧栏状态点判定；
 * - 静态渲染：总状态句随数据变、每项一行、动作按钮、语音模型行的链路一句、底部「重新运行安装引导」；
 * - 元素树：抽屉宽 520 / 标题 / 底部；「去处理」= 先关抽屉再跳深链；重新运行引导 = 关抽屉 + 关设置 + 跳 /onboarding?restart=1；
 *   「重新体检」= 让体检查询失效。
 * 本仓前端测试没有 DOM：整组件静态渲染看标记，hook 组件在探针里当函数调拿元素树（「一次只开一层」见 readiness-exclusive.test.tsx）。
 */
import React, { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Button, Drawer } from 'antd';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { navigateSpy } = vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    location: { protocol: 'http:', host: '127.0.0.1', search: '' },
  };
  return { navigateSpy: vi.fn() };
});

vi.mock('react-router-dom', async (importOriginal) => ({ ...(await importOriginal<typeof import('react-router-dom')>()), useNavigate: () => navigateSpy }));

import { ReadinessDrawer, ReadinessFooter } from '../src/components/readiness/ReadinessDrawer';
import { ReadinessPanel, ReadinessPanelView, ReadinessSummaryView } from '../src/components/readiness/ReadinessPanel';
import { deriveReadinessOverall, deriveReadinessRows, readinessIndicator, voiceLinkNote } from '../src/components/readiness/readinessModel';
import { deriveSetupSummary } from '../src/components/setup/setupModel';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useReadiness } from '../src/store/readiness';
import { useSettingsModal } from '../src/store/settingsModal';
import { O5_SETTINGS_PATH, type VoiceLinkInfo } from '../src/store/voiceLink';
import type { AgentCliStatus, HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const t = zh.readiness;
const ENDPOINT = 'wss://model.invalid/v1/realtime';

const ITEMS: HealthPrecheckItem[] = [
  { key: 'sqlite', label: 'sqlite', status: 'ok', detail: '库文件可写' },
  { key: 'o5-adapter', label: 'o5', status: 'ok', detail: `已配置 ${ENDPOINT}`, action: { label: '查看配置', href: '/settings?ns=o5-adapter' } },
  { key: 'brain', label: 'brain', status: 'fail', detail: '缺 API Key', action: { label: '去填 Key', href: '/settings?ns=brain&field=apiKey' } },
  { key: 'asr', label: 'asr', status: 'ok', off: true, detail: '用户关掉了语音转写', action: { label: '去开启', href: '/settings?ns=asr&field=enabled' } },
  { key: 'embedding', label: 'embedding', status: 'warn', detail: '本机模型未下载', action: { label: '下载模型', href: '/settings?ns=search&field=localModel' } },
  { key: 'data-dir', label: 'data-dir', status: 'ok', detail: 'data/ 可写' },
];
const ALL_OK = ITEMS.map((item) => ({ ...item, status: 'ok' as const }));
const BRAIN_OK = ITEMS.map((item) => (item.key === 'brain' ? { ...item, status: 'ok' as const } : item));

const IDLE: VoiceLinkInfo = { state: 'ready', endpointConfigured: true, target: ENDPOINT };
const CONNECTED: VoiceLinkInfo = { state: 'connected', endpointConfigured: true, target: ENDPOINT };
const QUEUED: VoiceLinkInfo = { state: 'connecting', phase: 'queued', queuePosition: 2, endpointConfigured: true, target: ENDPOINT };
const FAILED: VoiceLinkInfo = { state: 'failed', reason: 'connect ECONNREFUSED', endpointConfigured: true, target: ENDPOINT };
const LOADING: VoiceLinkInfo = { state: 'loading', endpointConfigured: false, target: '' };

const count = (html: string, pattern: RegExp): number => html.match(pattern)?.length ?? 0;

function find(node: ReactNode, match: (element: ReactElement) => boolean): ReactElement | undefined {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, match);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  if (match(node)) return node;
  return find((node.props as { children?: ReactNode }).children, match);
}

function client(items?: HealthPrecheckItem[]): QueryClient {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false, staleTime: Number.POSITIVE_INFINITY } } });
  if (items !== undefined) queryClient.setQueryData(PRECHECK_QUERY_KEY, { items });
  queryClient.setQueryData(['config', 'o5-adapter'], { namespace: 'o5-adapter', label: '语音模型', fields: [{ key: 'backendWsUrl', value: ENDPOINT }, { key: 'dialect', value: 'semantic-v5' }] });
  return queryClient;
}

function renderWith(queryClient: QueryClient, node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

afterEach(() => {
  seedStore(useReadiness, { open: false });
  useSettingsModal.setState({ open: false, target: null });
  navigateSpy.mockClear();
});

describe('readinessModel', () => {
  it('一项一行：顺序照服务端，标签与诊断体检同口径，off =「未开启」，语音模型 / 任务模型是必需项', () => {
    const rows = deriveReadinessRows(ITEMS, zh);
    expect(rows.map((row) => row.key)).toEqual(ITEMS.map((item) => item.key));
    expect(rows.map((row) => row.label)).toEqual(['SQLite 数据库', '语音模型（MiniCPM-o 5.5）', '任务模型（后台 Agent）', '语音转写（ASR）', 'Embedding（记忆检索）', 'data/ 目录']);
    expect(rows.map((row) => row.state)).toEqual(['ok', 'ok', 'fail', 'off', 'warn', 'ok']);
    expect(rows.filter((row) => row.required).map((row) => row.key)).toEqual(['o5-adapter', 'brain']);
    expect(rows.find((row) => row.key === 'brain')).toMatchObject({ href: '/settings?ns=brain&field=apiKey', actionLabel: '去填 Key' });
    expect(rows.find((row) => row.key === 'sqlite')?.href).toBeUndefined();
    // GPT-Live 协议：语音模型一行换标题
    expect(deriveReadinessRows(ITEMS, zh, { voiceDialect: 'gpt-live' })[1]?.label).toBe('语音模型（GPT-Live）');
  });

  it('语音模型一行注当前链路：空闲 / 已连接 / 排队 / 连接失败（带原因）', () => {
    expect(voiceLinkNote(IDLE, t.link)).toBe('当前链路：空闲');
    expect(voiceLinkNote(CONNECTED, t.link)).toBe('当前链路：已连接');
    expect(voiceLinkNote(QUEUED, t.link)).toBe('当前链路：排队中 · 第 2 位');
    expect(voiceLinkNote(FAILED, t.link)).toBe('当前链路：连接失败（connect ECONNREFUSED）');
    expect(voiceLinkNote(LOADING, t.link)).toBe('当前链路：未知');
    const voice = deriveReadinessRows(ITEMS, zh, { link: CONNECTED })[1];
    expect(voice).toMatchObject({ state: 'ok', link: '当前链路：已连接', href: '/settings?ns=o5-adapter', actionLabel: '查看配置' });
    expect(voice?.linkAttention).toBeUndefined();
    // 别的行不注链路
    expect(deriveReadinessRows(ITEMS, zh, { link: CONNECTED })[2]?.link).toBeUndefined();
  });

  it('链路要人处理：体检正常也按待处理，落点换成链路给的；体检本身缺失时保持缺失与原落点', () => {
    const voice = deriveReadinessRows(ITEMS, zh, { link: FAILED })[1];
    expect(voice).toMatchObject({ state: 'warn', checkState: 'ok', linkAttention: true, href: O5_SETTINGS_PATH, actionLabel: t.goHandle });
    const missing = ITEMS.map((item) => (item.key === 'o5-adapter' ? { ...item, status: 'fail' as const, action: { label: '去填端点', href: '/settings?ns=o5-adapter&field=backendWsUrl' } } : item));
    const unconfigured: VoiceLinkInfo = { state: 'unconfigured', endpointConfigured: false, target: '' };
    expect(deriveReadinessRows(missing, zh, { link: unconfigured })[1]).toMatchObject({ state: 'fail', linkAttention: true, actionLabel: '去填端点', link: '当前链路：未配置' });
  });

  it('体检里没有语音模型项（老服务端）：最前补一行「语音链路」，只呈现链路；链路状态未知时不补', () => {
    const legacy = ITEMS.filter((item) => item.key !== 'o5-adapter');
    const [first] = deriveReadinessRows(legacy, zh, { link: FAILED });
    expect(first).toMatchObject({ key: 'voice-link', label: t.link.title, state: 'warn', detail: '连不上语音模型', link: '当前链路：连接失败（connect ECONNREFUSED）', href: O5_SETTINGS_PATH, required: false });
    expect(deriveReadinessRows(legacy, zh, { link: CONNECTED })[0]).toMatchObject({ key: 'voice-link', state: 'ok', detail: '语音模型已连接' });
    expect(deriveReadinessRows(legacy, zh, { link: LOADING }).map((row) => row.key)).toEqual(legacy.map((item) => item.key));
    // 体检里有语音模型项：不另补
    expect(deriveReadinessRows(ITEMS, zh, { link: FAILED }).filter((row) => row.key === 'voice-link')).toEqual([]);
  });

  it('提示词可能已过期：原因按明细拼当前语言、按钮同就绪清单；子智能体一行带各 CLI 明细', () => {
    const agents: AgentCliStatus[] = [
      { name: 'claude', driver: 'claude', label: 'Claude Code', enabled: true, builtin: true, isDefault: true, binPath: 'claude', mode: 'acp', modeExplicit: false, approvals: true, questions: 'mcp', modeSummary: 's', viaNpx: false, found: true, installHint: '' },
    ];
    const items: HealthPrecheckItem[] = [
      { key: 'executor', label: 'executor', status: 'ok', detail: '1 个可用', agents },
      {
        key: 'prompt-freshness',
        label: 'prompts',
        status: 'warn',
        detail: 'server text',
        action: { label: '去看看', href: '/settings?ns=brain&field=systemPrompt' },
        prompts: [{ namespace: 'brain', key: 'systemPrompt', label: 'brain.systemPrompt', reasons: [{ kind: 'runtime-context' }] }],
      },
    ];
    const [executor, prompts] = deriveReadinessRows(items, zh);
    expect(executor?.agents).toEqual(agents);
    expect(prompts).toMatchObject({ label: zh.setup.essentials.promptFreshness.title, actionLabel: zh.setup.promptFreshness.action, href: '/settings?ns=brain&field=systemPrompt' });
    expect(prompts?.detail).toContain('任务模型系统提示词');
    expect(prompts?.detail).toContain(zh.setup.promptFreshness.runtimeContext);
    const html = renderWith(client(items), <ReadinessPanel onNavigate={() => undefined} />);
    expect(html).toContain('class="cpm-setup-agents"');
    expect(html).toContain('data-agent="claude"');
  });

  it('总状态：检查中 / 不可用 / 还差 N 项（必需项口径同开始页）/ 可以开始还有 N 项 / 一切就绪', () => {
    const overall = (items: HealthPrecheckItem[] | undefined, error: unknown = null, link?: VoiceLinkInfo) =>
      deriveReadinessOverall({ rows: items !== undefined ? deriveReadinessRows(items, zh, link !== undefined ? { link } : {}) : undefined, summary: deriveSetupSummary(items, zh.setup), error });
    expect(overall(undefined)).toEqual({ kind: 'checking' });
    expect(overall(undefined, new Error('502'))).toEqual({ kind: 'unavailable' });
    expect(overall(ITEMS)).toEqual({ kind: 'blocked', count: 1, names: ['任务模型'] });
    expect(overall(BRAIN_OK)).toEqual({ kind: 'pending', count: 1 });
    // 链路一时连不上不算「不能开始」，只多一项待处理
    expect(overall(BRAIN_OK, null, FAILED)).toEqual({ kind: 'pending', count: 2 });
    expect(overall(ALL_OK)).toEqual({ kind: 'ready' });
  });

  it('侧栏状态点：链路要人处理 → 告警；会话中只看链路；空闲时必需项没就绪 → 告警 +「还不能开始」；体检未知只看链路', () => {
    const blocked = deriveSetupSummary(ITEMS, zh.setup);
    const ready = deriveSetupSummary(ALL_OK, zh.setup);
    const calm = (label: string): string => `${label} · ${zh.shell.sidebar.singleVoiceSession}`;
    expect(readinessIndicator(FAILED, ready, zh)).toEqual({ tone: 'warn', text: '连不上语音模型' });
    expect(readinessIndicator(CONNECTED, blocked, zh)).toEqual({ tone: 'ok', text: calm('语音模型已连接') });
    expect(readinessIndicator(QUEUED, blocked, zh).tone).toBe('muted');
    expect(readinessIndicator(IDLE, blocked, zh)).toEqual({ tone: 'warn', text: '还不能开始：任务模型未就绪' });
    expect(readinessIndicator(IDLE, ready, zh)).toEqual({ tone: 'ok', text: calm('语音模型已配置') });
    expect(readinessIndicator(IDLE, undefined, zh)).toEqual({ tone: 'ok', text: calm('语音模型已配置') });
    expect(readinessIndicator(LOADING, undefined, zh)).toEqual({ tone: 'muted', text: '链路状态未知' });
  });

  it('侧栏状态点 × 账户提供方的专门一句：只缺它那项 → 用它的话 + target=account-key；还缺别的 → 用它的话但点开仍是就绪中心；没给 keyBlock 不变', () => {
    const blocked = deriveSetupSummary(ITEMS, zh.setup);
    const only = { text: '示例：代管模型还差一步', action: '去补上', others: [] as const, open: () => undefined };
    expect(readinessIndicator(IDLE, blocked, zh, { keyBlock: only })).toEqual({ tone: 'warn', text: only.text, target: 'account-key' });
    expect(readinessIndicator(IDLE, blocked, zh)).toEqual({ tone: 'warn', text: '还不能开始：任务模型未就绪' });
    const voiceTitle = zh.setup.essentials.o5Adapter.title;
    const withOthers = { ...only, others: [{ key: 'o5-adapter', title: voiceTitle, href: '/settings' }] };
    expect(readinessIndicator(IDLE, blocked, zh, { keyBlock: withOthers })).toEqual({ tone: 'warn', text: only.text });
    expect(readinessIndicator(IDLE, deriveSetupSummary(ALL_OK, zh.setup), zh, { keyBlock: only }).tone).toBe('ok');
    // 会话进行中只看链路（与原口径一致）
    expect(readinessIndicator(CONNECTED, blocked, zh, { keyBlock: only }).tone).toBe('ok');
  });
});

describe('静态渲染', () => {
  it('每项一行（data-key 顺序照服务端）+ 动作按钮；必需项没就绪带「必需」；语音模型行注当前链路（空闲）', () => {
    const html = renderWith(client(ITEMS), <ReadinessPanel onNavigate={() => undefined} />);
    expect(count(html, /class="cpm-readiness-row"/g)).toBe(ITEMS.length);
    expect([...html.matchAll(/class="cpm-readiness-row" data-key="([^"]+)"/g)].map((match) => match[1])).toEqual(ITEMS.map((item) => item.key));
    expect(count(html, /cpm-readiness-action/g)).toBe(ITEMS.filter((item) => item.action !== undefined).length);
    expect(html).toContain('>去填 Key');
    expect(html).toContain('>下载模型');
    expect(count(html, new RegExp(`>${zh.common.required}<`, 'g'))).toBe(1);
    expect(html).toContain('>未开启<');
    expect(html).toContain('当前链路：空闲');
    expect(html).toContain('缺 API Key');
  });

  it('总状态句随数据变：还差 1 项 → 可以开始还有 1 项 → 一切就绪；没数据 = 正在体检', () => {
    const blocked = renderWith(client(ITEMS), <ReadinessPanel onNavigate={() => undefined} />);
    expect(blocked).toContain('data-kind="blocked"');
    expect(blocked).toContain(t.summary.blocked(1));
    expect(blocked).toContain(t.summary.blockedNames(['任务模型']));
    expect(blocked).toContain(t.summary.counts(3, ITEMS.length));
    expect(renderWith(client(BRAIN_OK), <ReadinessPanel onNavigate={() => undefined} />)).toContain(t.summary.pending(1));
    expect(renderWith(client(ALL_OK), <ReadinessPanel onNavigate={() => undefined} />)).toContain(t.summary.ready);
    const loading = renderWith(client(), <ReadinessPanel onNavigate={() => undefined} />);
    expect(loading).toContain(t.summary.checking);
    expect(loading).not.toContain('cpm-readiness-row');
  });

  it('体检接口不可用：一句话 + 提示，没有行', () => {
    const html = renderToStaticMarkup(<ReadinessPanelView t={t} overall={{ kind: 'unavailable' }} rows={undefined} fetching={false} onRefresh={() => undefined} onNavigate={() => undefined} />);
    expect(html).toContain(t.summary.unavailable);
    expect(html).toContain(t.summary.unavailableHint);
    expect(html).toContain(t.refresh);
    expect(html).not.toContain('cpm-readiness-row');
  });

  it('底部：重新运行安装引导 + 一句说明', () => {
    const html = renderToStaticMarkup(<ReadinessFooter t={t} onRerunGuide={() => undefined} />);
    expect(html).toContain(t.footer.rerunGuide);
    expect(html).toContain(t.footer.rerunGuideHint);
  });
});

describe('元素树：抽屉、去处理、重新运行引导、重新体检', () => {
  let drawer: ReactElement | undefined;
  let panel: ReactElement | undefined;
  function DrawerProbe(): null {
    drawer = ReadinessDrawer() as ReactElement;
    return null;
  }
  function PanelProbe({ onNavigate }: { onNavigate: (href: string) => void }): null {
    panel = ReadinessPanel({ onNavigate }) as ReactElement;
    return null;
  }

  it('右侧抽屉宽 520、读 store 的 open；去处理 = 先关抽屉再跳深链；重新运行引导 = 关抽屉 + 关设置 + 跳引导', () => {
    seedStore(useReadiness, { open: true });
    renderWith(client(ITEMS), <DrawerProbe />);
    expect(drawer?.type).toBe(Drawer);
    const props = drawer!.props as { open: boolean; width: number; title: string; footer: ReactElement<{ onRerunGuide: () => void }>; children: ReactElement<{ onNavigate: (href: string) => void }> };
    expect(props).toMatchObject({ open: true, width: 520, title: t.title });
    props.children.props.onNavigate('/settings?ns=brain&field=apiKey');
    expect(useReadiness.getState().open).toBe(false);
    expect(navigateSpy).toHaveBeenLastCalledWith('/settings?ns=brain&field=apiKey');
    useReadiness.setState({ open: true });
    useSettingsModal.setState({ open: true });
    expect(props.footer.type).toBe(ReadinessFooter);
    props.footer.props.onRerunGuide();
    expect(useReadiness.getState().open).toBe(false);
    expect(useSettingsModal.getState().open).toBe(false);
    expect(navigateSpy).toHaveBeenLastCalledWith('/onboarding?restart=1');
  });

  it('「重新体检」= 体检查询失效；总状态卡里的按钮调 onRefresh', () => {
    const queryClient = client(ITEMS);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    renderWith(queryClient, <PanelProbe onNavigate={() => undefined} />);
    (panel!.props as { onRefresh: () => void }).onRefresh();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: PRECHECK_QUERY_KEY });
    const onRefresh = vi.fn();
    const summary = ReadinessSummaryView({ t, overall: { kind: 'ready' }, fetching: false, onRefresh });
    const button = find(summary, (element) => element.type === Button) as ReactElement<{ onClick: () => void }> | undefined;
    button!.props.onClick();
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
