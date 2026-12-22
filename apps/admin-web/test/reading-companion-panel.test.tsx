/**
 * 浏览器伴读面板（静态渲染 + 纯函数；12-04 用户反馈「没看到伴读插件在哪设置」后的改版）：
 * - 「启用浏览器伴读」一个开关写两个键（companionSwitchState / companionWrites）：两项都关 / 都开 / 只开一项（两种半开）/ 还没取到 /
 *   配置文件锁定（开关置灰；补全只写没锁的；要补的那一项被锁住时给锁定提示代替按钮）/ 前台工具开关取不到时只看总开关；写入顺序（开：先总开关后工具；关：反过来）；
 * - 展示组件逐个连接状态：关着只有「启用」一行；开着出连接状态（状态点语义色 / 呼吸）+ 导出扩展（装扩展三步出着、没导出过时升一档）+ 装扩展三步；
 *   导出后路径可复制；端口被占 / 监听失败有「换端口」（落设置 › 浏览器伴读的端口字段）；半开提示与「一起打开」；后台三项（读长文 / 翻译 / 代操作 + 各自的小字）；
 * - 容器：两个配置面的值 → 开关状态；配置文件锁定的总开关置灰；后台三项 = brain-tools 的原生开关（伴读开着或其中有开着的才出）；
 * - 位置：设置 › 浏览器伴读（ReadingCompanionPane：组标题 + 高级设置、面板、页脚去能力页；不出「没有匹配的设置项」）与能力页「前台工具」顶部的卡片
 *   （在工具目录之前，带「在设置中打开」；page_read 行下不再挂面板）；插件没装上时卡片不出、设置分组给一句「服务端没有加载」；
 * - 英文文案同样渲染（文案全部来自 messages.readingCompanion）。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReadingCompanionStatus } from '@cpmo/protocol';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { ForegroundTab } from '../src/components/capabilities/ForegroundTab';
import {
  READING_COMPANION_SETTINGS_HREF,
  ReadingCompanionCard,
  ReadingCompanionPanel,
  ReadingCompanionPanelView,
  companionSwitchInputOf,
  type ReadingCompanionPanelViewProps,
} from '../src/components/capabilities/readingCompanion/ReadingCompanionPanel';
import {
  COMPANION_MASTER_KEY,
  COMPANION_TOOLS_KEY,
  companionSwitchState,
  companionWrites,
  readingCompanionView,
  rowStatusOf,
  type CompanionSwitchInput,
  type ReadingCompanionView,
} from '../src/components/capabilities/readingCompanion/readingCompanionModel';
import { ReadingCompanionPane } from '../src/components/settings/modal/panes/ReadingCompanionPane';
import { buildSettingsSections } from '../src/components/settings/settingsSections';
import { readingCompanionStatusKey } from '../src/hooks/useReadingCompanion';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigNamespaceDescriptor, ForegroundToolInfo } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

function setLocale(locale: Locale): void {
  seedStore(useLocaleStore, { preference: locale, locale });
}

beforeEach(() => setLocale('zh-CN'));

const zh = getMessages('zh-CN').readingCompanion;
const PORT = 18931;
const LOCK = '由配置文件 /etc/cpmo/config.json 提供';

function wrap(node: ReactNode, client = new QueryClient(), entry = '/capabilities?tab=foreground'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 纯文本（去标签），断言文案时不受 antd 包裹结构影响。 */
function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

/** 某个 data-* 标记的 <button …> 开标签。 */
function buttonTag(html: string, marker: string): string {
  return new RegExp(`<button[^>]*${marker}[^>]*>`).exec(html)?.[0] ?? '';
}

// ─── 「启用浏览器伴读」：一个开关写两个键 ─────────────────────────────────────

describe('companionSwitchState / companionWrites（纯函数）', () => {
  const state = (input: CompanionSwitchInput) => companionSwitchState(input);

  it('两项都关：off、未选中、可点；打开 = 先写总开关、再写前台工具开关', () => {
    const input = { master: false, tools: false };
    expect(state(input)).toEqual({ kind: 'off', checked: false, disabled: false, fix: [] });
    expect(companionWrites(input, true)).toEqual([
      { ...COMPANION_MASTER_KEY, value: true },
      { ...COMPANION_TOOLS_KEY, value: true },
    ]);
    expect(companionWrites(input, false)).toEqual([]);
  });

  it('两项都开：on、选中；关掉 = 先关前台工具、再关总开关（不留「工具开着、伴读关着」的中间态给语音模型）', () => {
    const input = { master: true, tools: true };
    expect(state(input)).toEqual({ kind: 'on', checked: true, disabled: false, fix: [] });
    expect(companionWrites(input, false)).toEqual([
      { ...COMPANION_TOOLS_KEY, value: false },
      { ...COMPANION_MASTER_KEY, value: false },
    ]);
    expect(companionWrites(input, true)).toEqual([]);
  });

  it('只开了伴读（前台工具关着）：toolsOff、开关显示开（跟总开关走）；一键补全只写前台工具开关；关掉只写总开关', () => {
    const input = { master: true, tools: false };
    expect(state(input)).toEqual({ kind: 'toolsOff', checked: true, disabled: false, fix: [{ ...COMPANION_TOOLS_KEY, value: true }] });
    expect(companionWrites(input, false)).toEqual([{ ...COMPANION_MASTER_KEY, value: false }]);
  });

  it('只开了前台工具（伴读关着）：masterOff、开关显示关；一键补全只写总开关；打开同样只写总开关', () => {
    const input = { master: false, tools: true };
    expect(state(input)).toEqual({ kind: 'masterOff', checked: false, disabled: false, fix: [{ ...COMPANION_MASTER_KEY, value: true }] });
    expect(companionWrites(input, true)).toEqual([{ ...COMPANION_MASTER_KEY, value: true }]);
  });

  it('总开关还没取到：loading、不可点、不补全', () => {
    expect(state({ master: undefined, tools: true })).toEqual({ kind: 'loading', checked: false, disabled: true, fix: [] });
  });

  it('前台工具开关取不到（语音模型面不在）：只看总开关，也不写它', () => {
    expect(state({ master: true, tools: undefined }).kind).toBe('on');
    expect(state({ master: false, tools: undefined }).kind).toBe('off');
    expect(companionWrites({ master: false, tools: undefined }, true)).toEqual([{ ...COMPANION_MASTER_KEY, value: true }]);
  });

  it('配置文件锁定：总开关锁住 → 开关置灰并带锁定提示；锁住的键一律不写', () => {
    const locked = state({ master: true, tools: true, masterLock: LOCK });
    expect(locked).toMatchObject({ kind: 'on', checked: true, disabled: true, lock: LOCK });
    expect(companionWrites({ master: true, tools: true, masterLock: LOCK }, false)).toEqual([{ ...COMPANION_TOOLS_KEY, value: false }]);
    // 前台工具开关锁住：开关仍可点，只写总开关
    expect(state({ master: false, tools: false, toolsLock: LOCK })).toMatchObject({ kind: 'off', disabled: false });
    expect(companionWrites({ master: false, tools: false, toolsLock: LOCK }, true)).toEqual([{ ...COMPANION_MASTER_KEY, value: true }]);
  });

  it('半开、但要补的那一项被锁住：不给补全按钮（fix 空），改给锁定提示', () => {
    expect(state({ master: true, tools: false, toolsLock: LOCK })).toEqual({ kind: 'toolsOff', checked: true, disabled: false, fix: [], fixLock: LOCK });
    expect(state({ master: false, tools: true, masterLock: LOCK })).toEqual({ kind: 'masterOff', checked: false, disabled: true, lock: LOCK, fix: [], fixLock: LOCK });
    // 锁住的是不用补的那一项：照常补全
    expect(state({ master: true, tools: false, masterLock: LOCK })).toMatchObject({ kind: 'toolsOff', fix: [{ ...COMPANION_TOOLS_KEY, value: true }] });
    expect(state({ master: true, tools: false, masterLock: LOCK }).fixLock).toBeUndefined();
  });

  it('状态点语义色 → 设置行状态点', () => {
    expect([rowStatusOf('ok'), rowStatusOf('warning'), rowStatusOf('critical'), rowStatusOf('muted')]).toEqual(['ok', 'warn', 'fail', 'off']);
  });
});

// ─── 展示组件 ───────────────────────────────────────────────────────────────

function renderView(view: ReadingCompanionView, extra: Partial<ReadingCompanionPanelViewProps> = {}): string {
  const on = view.kind !== 'off';
  const props: ReadingCompanionPanelViewProps = {
    variant: 'settings',
    view,
    switchState: companionSwitchState({ master: on, tools: on }),
    saving: false,
    onToggle: () => undefined,
    onFix: () => undefined,
    exporting: false,
    onExport: () => undefined,
    ...extra,
  };
  return wrap(<ReadingCompanionPanelView {...props} />);
}

const PLACEHOLDERS = { read: <span data-bg="read" />, translate: <span data-bg="translate" />, act: <span data-bg="act" /> };

describe('ReadingCompanionPanelView · 开关与连接状态', () => {
  it('关着：只有「启用浏览器伴读」一行（开关未选中），不出连接状态 / 导出 / 装扩展三步 / 半开提示', () => {
    const html = renderView({ kind: 'off' });
    expect(textOf(html)).toContain('启用浏览器伴读');
    expect(buttonTag(html, 'data-rc-enable')).toContain('aria-checked="false"');
    expect(html).toContain('data-key="enabled"');
    expect(html).not.toContain('data-rc-status');
    expect(html).not.toContain('data-rc-export');
    expect(html).not.toContain('data-rc-guide');
    expect(html).not.toContain('data-rc-partial');
    expect(html).toContain('data-rc-switch="off"');
  });

  it('等扩展连入：开关选中；橙色呼吸状态点 + 127.0.0.1:<端口>；导出可点且升一档（primary）；装扩展三步（chrome://extensions 可复制、导出目录名）', () => {
    const html = renderView({ kind: 'waiting', port: PORT });
    expect(buttonTag(html, 'data-rc-enable')).toContain('aria-checked="true"');
    expect(html).toContain('data-rc-status="waiting"');
    expect(html).toContain('data-tone="warning"');
    expect(html).toContain('data-status="warn"');
    expect(html).toContain('cap-rc-row-pending');
    expect(textOf(html)).toContain('等待扩展连入');
    expect(textOf(html)).toContain(`127.0.0.1:${PORT}`);
    const exportTag = buttonTag(html, 'data-rc-export');
    expect(exportTag).not.toContain('disabled');
    expect(exportTag).toContain('ant-btn-primary');
    expect(html).toContain('data-rc-guide');
    for (const part of ['chrome://extensions', '开发者模式', '加载已解压的扩展程序', 'cpmo-reading-companion']) expect(textOf(html)).toContain(part);
    expect(html).toContain('ant-typography-copy');
  });

  it('已连接：绿点 +「已连接 · Chrome · v0.2.0」；不出装扩展三步；导出过 → 路径可复制 + 刷新提示，按钮变「重新导出」且回到普通档', () => {
    const html = renderView(
      readingCompanionView({ status: { enabled: true, listening: true, port: PORT, connected: true, recentlyAlive: true, tokenConfigured: true, browser: 'Mozilla/5.0 (Macintosh) Chrome/131.0.0.0 Safari/537.36', extensionVersion: '0.2.0' } }),
      { lastExport: { path: '/Users/me/Downloads/cpmo-reading-companion', port: PORT } },
    );
    expect(html).toContain('data-rc-status="connected"');
    expect(html).toContain('data-tone="ok"');
    expect(html).toContain('data-status="ok"');
    expect(html).not.toContain('cap-rc-row-pending');
    const text = textOf(html);
    for (const part of ['已连接', 'Chrome', 'v0.2.0', '/Users/me/Downloads/cpmo-reading-companion', '点刷新按钮', '重新导出']) expect(text).toContain(part);
    expect(html).not.toContain('data-rc-guide');
    expect(html).toContain('data-rc-exported');
    expect(buttonTag(html, 'data-rc-export')).not.toContain('ant-btn-primary');
  });

  it('重连中：橙色呼吸点 +「扩展正在重连」；不出装扩展三步', () => {
    const html = renderView({ kind: 'reconnecting', port: PORT });
    expect(html).toContain('data-rc-status="reconnecting"');
    expect(html).toContain('cap-rc-row-pending');
    expect(textOf(html)).toContain('扩展正在重连');
    expect(html).not.toContain('data-rc-guide');
  });

  it('端口被占：「端口 18931 被占用 · 每 30 秒自动重试」+「换端口」落设置 › 浏览器伴读的端口字段（二级高级设置）', () => {
    const html = renderView({ kind: 'portInUse', port: PORT });
    expect(html).toContain('data-rc-status="portInUse"');
    expect(textOf(html)).toContain(`端口 ${PORT} 被占用`);
    expect(textOf(html)).toContain('每 30 秒自动重试');
    expect(html).toMatch(/href="\/settings\?ns=reading-companion&amp;field=port"[^>]*data-rc-change-port|data-rc-change-port[^>]*href="\/settings\?ns=reading-companion&amp;field=port"/);
  });

  it('监听失败：红点 + 换端口；正在开启：呼吸点；不可用：导出禁用（提示先打开）', () => {
    const failed = renderView({ kind: 'listenFailed', port: PORT });
    expect(failed).toContain('data-tone="critical"');
    expect(failed).toContain('data-status="fail"');
    expect(textOf(failed)).toContain(`端口 ${PORT} 监听失败`);
    expect(failed).toContain('data-rc-change-port');
    const starting = renderView({ kind: 'starting', port: PORT });
    expect(textOf(starting)).toContain('正在开启监听');
    expect(starting).toContain('cap-rc-row-pending');
    const unavailable = renderView({ kind: 'unavailable' });
    expect(textOf(unavailable)).toContain('服务端没有加载浏览器伴读');
    expect(buttonTag(unavailable, 'data-rc-export')).toContain('disabled');
  });

  it('锁定：开关置灰；保存中：开关转圈', () => {
    const locked = renderView({ kind: 'waiting', port: PORT }, { switchState: companionSwitchState({ master: true, tools: true, masterLock: LOCK }) });
    expect(buttonTag(locked, 'data-rc-enable')).toContain('disabled');
    const saving = renderView({ kind: 'off' }, { saving: true });
    expect(buttonTag(saving, 'data-rc-enable')).toContain('ant-switch-loading');
  });
});

describe('ReadingCompanionPanelView · 半开提示与后台三项', () => {
  it('伴读开着、前台工具关着：提示「暂时用不上」+「一起打开」', () => {
    const html = renderView({ kind: 'connected', port: PORT }, { switchState: companionSwitchState({ master: true, tools: false }) });
    expect(html).toContain('data-rc-partial="toolsOff"');
    expect(textOf(html)).toContain(zh.partial.toolsOff);
    expect(buttonTag(html, 'data-rc-fix')).not.toBe('');
    expect(textOf(html)).toContain('一起打开');
  });

  it('前台工具开着、伴读关着：提示「只会回未启用」+「一起打开」；连接状态不出', () => {
    const html = renderView({ kind: 'off' }, { switchState: companionSwitchState({ master: false, tools: true }) });
    expect(html).toContain('data-rc-partial="masterOff"');
    expect(textOf(html)).toContain(zh.partial.masterOff);
    expect(buttonTag(html, 'data-rc-fix')).not.toBe('');
    expect(html).not.toContain('data-rc-status');
  });

  it('要补的那一项被锁住：没有「一起打开」，给锁定提示', () => {
    const html = renderView({ kind: 'connected', port: PORT }, { switchState: companionSwitchState({ master: true, tools: false, toolsLock: LOCK }) });
    expect(html).toContain('data-rc-partial="toolsOff"');
    expect(html).not.toContain('data-rc-fix');
    expect(textOf(html)).toContain(LOCK);
  });

  it('后台三项：读长文 / 翻译网页（正文会发给任务模型）/ 替我在网页上操作（操作前会弹授权卡），控件在后', () => {
    const html = renderView({ kind: 'waiting', port: PORT }, { background: PLACEHOLDERS });
    expect(html).toContain('data-rc-background');
    const text = textOf(html);
    for (const part of ['后台还能做（可选）', '读长文、备讲解剧本', '翻译网页', '正文会发给任务模型', '替我在网页上操作', '操作前会弹授权卡']) expect(text).toContain(part);
    for (const item of ['read', 'translate', 'act']) expect(html).toContain(`data-bg="${item}"`);
    expect(renderView({ kind: 'waiting', port: PORT })).not.toContain('data-rc-background');
  });

  it('卡片版：标题 + 一句介绍 +「在设置中打开」（/settings?g=browser）；设置版没有卡片头', () => {
    const card = renderView({ kind: 'off' }, { variant: 'card' });
    expect(card).toContain('cap-rc-v-card');
    expect(textOf(card)).toContain(zh.intro);
    expect(card).toMatch(/href="\/settings\?g=browser"[^>]*data-rc-open-settings|data-rc-open-settings[^>]*href="\/settings\?g=browser"/);
    expect(READING_COMPANION_SETTINGS_HREF).toBe('/settings?g=browser');
    const pane = renderView({ kind: 'off' });
    expect(pane).not.toContain('data-rc-open-settings');
    expect(pane).not.toContain(zh.intro);
  });

  it('英文：文案来自 messages.readingCompanion（en），不串中文', () => {
    setLocale('en');
    const html = renderView({ kind: 'waiting', port: PORT }, { background: PLACEHOLDERS, switchState: companionSwitchState({ master: true, tools: false }) });
    const text = textOf(html);
    for (const part of ['Enable browser reading companion', 'Waiting for the extension', 'Export extension', 'Load unpacked', 'Turn both on', 'Act on pages for me']) expect(text).toContain(part);
    expect(text).not.toMatch(/[一-鿿]/);
  });
});

// ─── 容器与位置 ─────────────────────────────────────────────────────────────

const field = (key: string, value: unknown, extra: Record<string, unknown> = {}) => ({
  key,
  kind: typeof value === 'boolean' ? 'boolean' : 'number',
  defaultValue: value,
  value,
  source: 'db',
  uiHint: { label: key, help: `${key} 说明`, tier: key === 'enabled' ? 'common' : 'advanced' },
  ...extra,
});
const configOf = (namespace: string, fields: unknown[]) => ({ namespace, label: namespace, version: 1, fields }) as unknown as ConfigNamespaceDescriptor;
const fileLock = { source: 'file', sourceFile: '/etc/cpmo/config.json' };

interface Seed {
  master: boolean;
  tools?: boolean;
  status?: ReadingCompanionStatus;
  masterLocked?: boolean;
  background?: Partial<Record<'pageReadEnabled' | 'pageTranslateEnabled' | 'pageActEnabled', boolean>>;
}

function seededClient({ master, tools = master, status, masterLocked = false, background = {} }: Seed): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'reading-companion'], configOf('reading-companion', [field('enabled', master, masterLocked ? fileLock : {}), field('port', PORT)]));
  client.setQueryData(['config', 'o5-adapter'], configOf('o5-adapter', [field('readingCompanionEnabled', tools)]));
  client.setQueryData(
    ['config', 'brain-tools'],
    configOf('brain-tools', [field('pageReadEnabled', background.pageReadEnabled ?? false), field('pageTranslateEnabled', background.pageTranslateEnabled ?? false), field('pageActEnabled', background.pageActEnabled ?? false)]),
  );
  if (status !== undefined) client.setQueryData(readingCompanionStatusKey(master), status);
  return client;
}

const OFF_STATUS: ReadingCompanionStatus = { enabled: false, listening: false, port: PORT, connected: false, recentlyAlive: false, tokenConfigured: false };
const WAITING_STATUS: ReadingCompanionStatus = { enabled: true, listening: true, port: PORT, connected: false, recentlyAlive: false, tokenConfigured: true };

describe('ReadingCompanionPanel（容器）', () => {
  it('companionSwitchInputOf：读两个配置面的值与配置文件锁', () => {
    const input = companionSwitchInputOf(configOf('reading-companion', [field('enabled', true, fileLock)]), configOf('o5-adapter', [field('readingCompanionEnabled', false)]));
    expect(input.master).toBe(true);
    expect(input.tools).toBe(false);
    expect(input.masterLock).toContain('/etc/cpmo/config.json');
    expect(input.toolsLock).toBeUndefined();
    expect(companionSwitchInputOf(undefined, undefined)).toEqual({ master: undefined, tools: undefined });
  });

  it('两项都关：开关未选中；不出连接状态与后台三项', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: false, status: OFF_STATUS }));
    expect(html).toContain('data-rc-switch="off"');
    expect(buttonTag(html, 'data-rc-enable')).toContain('aria-checked="false"');
    expect(html).not.toContain('data-rc-status');
    expect(html).not.toContain('data-rc-background');
  });

  it('两项都开、等扩展：开关选中；连接状态 + 装扩展三步；后台三项是 brain-tools 的原生开关', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: true, status: WAITING_STATUS }));
    expect(html).toContain('data-rc-switch="on"');
    expect(html).toContain('data-rc-status="waiting"');
    expect(html).toContain('data-rc-guide');
    for (const key of ['pageReadEnabled', 'pageTranslateEnabled', 'pageActEnabled']) expect(html).toContain(`data-native-switch="brain-tools.${key}"`);
  });

  it('伴读关着、但后台三项里有开着的：后台块照样出（能关掉）', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: false, status: OFF_STATUS, background: { pageActEnabled: true } }));
    expect(html).toContain('data-rc-background');
  });

  it('只开了一项：半开提示 +「一起打开」', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: true, tools: false, status: WAITING_STATUS }));
    expect(html).toContain('data-rc-partial="toolsOff"');
    expect(html).toContain('data-rc-fix');
  });

  it('总开关由配置文件提供：开关置灰（服务端也会拒写）', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: true, masterLocked: true, status: WAITING_STATUS }));
    expect(buttonTag(html, 'data-rc-enable')).toContain('disabled');
  });

  it('连接状态还没取到：「正在读取连接状态…」', () => {
    const html = wrap(<ReadingCompanionPanel />, seededClient({ master: true }));
    expect(html).toContain('data-rc-status="loading"');
    expect(textOf(html)).toContain('正在读取连接状态');
  });
});

describe('位置：设置 › 浏览器伴读', () => {
  const registry = [{ namespace: 'reading-companion', label: '浏览器伴读' }];
  const sections = buildSettingsSections(registry, getMessages('zh-CN').settings);
  const browser = sections.find((section) => section.key === 'browser')!;

  it('组标题「浏览器伴读」+ 高级设置；下面是伴读面板（「启用」不再出通用行，也不出「没有匹配的设置项」）+ 页脚去能力页伴读卡片', () => {
    const html = wrap(<ReadingCompanionPane section={browser} sections={sections} />, seededClient({ master: false, status: OFF_STATUS }), '/');
    expect(html).toContain('data-namespace="reading-companion"');
    expect(html).toContain('data-key="group:reading-companion"');
    expect(html).toContain('data-rc-enable');
    expect(html).toContain('cap-rc-v-settings');
    // 「启用」只有伴读面板那一个开关
    expect(html.match(/data-key="enabled"/g)).toHaveLength(1);
    expect(html).not.toContain(getMessages('zh-CN').settings.compact.noFields);
    expect(html).toMatch(/href="\/capabilities\?tab=foreground#reading-companion"[^>]*data-rc-pointer="capabilities"|data-rc-pointer="capabilities"[^>]*href="\/capabilities\?tab=foreground#reading-companion"/);
    // 页脚在面板之后
    expect(html.indexOf('data-rc-pointer="capabilities"')).toBeGreaterThan(html.indexOf('data-rc-enable'));
  });

  it('注册表里没有伴读面（插件没装上 / 旧服务端）：一句「服务端没有加载浏览器伴读」', () => {
    const bare = buildSettingsSections([], getMessages('zh-CN').settings);
    const html = wrap(<ReadingCompanionPane section={bare.find((section) => section.key === 'browser')!} sections={bare} />, new QueryClient(), '/');
    expect(textOf(html)).toContain('服务端没有加载浏览器伴读');
    expect(html).not.toContain('data-rc-enable');
  });
});

describe('位置：能力页「前台工具」顶部的伴读卡片', () => {
  const tool = (name: string, extra: Partial<ForegroundToolInfo> = {}): ForegroundToolInfo => ({
    name,
    description: `${name} 描述。`,
    source: 'builtin',
    parameters: { type: 'object', properties: {} },
    enabled: false,
    configuredEnabled: false,
    ...extra,
  });

  it('卡片在工具目录之前（id=reading-companion，带「在设置中打开」）；page_read 行照常有自己的主开关，行下不再挂面板', () => {
    const client = seededClient({ master: false, status: OFF_STATUS });
    client.setQueryData(['tools', 'foreground'], [tool('take_photo', { configKey: 'photoEnabled' }), tool('page_read', { configKey: 'readingCompanionEnabled' })]);
    client.setQueryData(['config', 'o5-adapter'], configOf('o5-adapter', [field('readingCompanionEnabled', false), field('photoEnabled', false)]));
    const html = wrap(<ForegroundTab onOpenTool={() => undefined} />, client);
    const cardAt = html.indexOf('id="reading-companion"');
    const firstRow = html.indexOf('data-tool="take_photo"');
    expect(cardAt).toBeGreaterThan(-1);
    expect(cardAt).toBeLessThan(firstRow);
    expect(html.match(/data-reading-companion=/g)).toHaveLength(1);
    expect(html.indexOf('data-reading-companion=')).toBeLessThan(firstRow);
    expect(html).toContain('data-rc-open-settings');
    // page_read 行：主开关仍是 o5-adapter.readingCompanionEnabled；行之后没有伴读面板
    const rowAt = html.indexOf('data-tool="page_read"');
    expect(html.slice(rowAt)).toContain('data-native-switch="o5-adapter.readingCompanionEnabled"');
    expect(html.slice(rowAt)).not.toContain('data-reading-companion=');
    expect(html).not.toContain('tool-page_read-reading-companion');
  });

  it('插件没装上（伴读配置面读不到）：卡片不出', () => {
    expect(wrap(<ReadingCompanionCard />, new QueryClient())).toBe('');
  });
});
