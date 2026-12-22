/**
 * 设置信息架构第二轮（10-16）新拆出的块与改过的组面（静态渲染）：
 * - 数据与隐私（08-05）：组顶一行指引（记忆参数 → 记忆页设置抽屉）+ 存档 / 录音 / 推送三组 + 「数据位置」（桌面端「在文件管理器中显示」
 *   按系统措辞——macOS 访达 / Windows 资源管理器 / Linux 文件管理器；浏览器里复制路径）
 *   + 「导出配置」（GET /api/v1/config/export 下载）；记忆两面不在这里；
 * - 开发者（08-08 / 08-09）：组顶只有就绪中心一行指引（不再内嵌就绪体检）+ 观测页 + 开发者选项 + 「构建信息」（提交 / 构建时间 / Node / 渠道 / 平台）；
 *   指引行的动作 = 关设置弹窗 + 打开就绪中心；
 * - 权限与安全（08-04）：权限档位 / 命令执行 / 声纹锁三组；高风险工具前缀不在主行，「高级设置（N）」整面计数里含它；
 * - 「已移到某页」（X2）：MovedFieldNotice 对页内家字段给「去记忆页」并带上抽屉地址；搜索结果行标「在「记忆」页」。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + MemoryRouter + QueryClientProvider（数据预先 setQueryData）；store 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', origin: 'http://test.local', search: '' },
  };
});

import { APP_INFO_QUERY_KEY, type AppInfo } from '../src/api/app';
import { MovedFieldNotice } from '../src/components/settings/CapabilityNotice';
import { SettingsSearchResults } from '../src/components/settings/search/SettingsSearch';
import { buildSearchIndex, searchSettings } from '../src/components/settings/search/searchModel';
import { BuildInfoRows, buildInfoRowsOf } from '../src/components/settings/BuildInfoRows';
import { CONFIG_EXPORT_FILENAME, ConfigExportRow, DataLocationRows, dataLocationsOf } from '../src/components/settings/DataLocationRows';
import { DataPane, MEMORY_SETTINGS_HREF } from '../src/components/settings/modal/panes/DataPane';
import { DiagnosticsPane, openReadinessFromSettings } from '../src/components/settings/modal/panes/DiagnosticsPane';
import { PermissionPane } from '../src/components/settings/modal/panes/PermissionPane';
import { buildSettingsSections } from '../src/components/settings/settingsSections';
import { useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useReadiness } from '../src/store/readiness';
import { useSettingsModal } from '../src/store/settingsModal';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const INFO: AppInfo = {
  product: 'CPM-o Desktop',
  version: '0.2.36',
  commit: 'c0ffee1',
  builtAt: '2026-10-16T08:00:00.000Z',
  channel: 'darwin-arm64',
  desktop: false,
  platform: 'darwin',
  arch: 'arm64',
  node: 'v22.11.0',
  home: '/Users/me',
  dataDir: '/Users/me/.cpm-harness/data',
  configFile: '/Users/me/.cpm-harness/config.json',
  configFileExists: false,
  logFile: null,
  appPath: null,
  updateBase: 'https://example.invalid/',
  canAutoInstall: false,
};
const DESKTOP: AppInfo = { ...INFO, desktop: true, configFileExists: true, logFile: '/Users/me/Library/Logs/cpm.log' };

const field = (key: string, label: string, tier: ConfigFieldDescriptor['uiHint']['tier'], kind: ConfigFieldDescriptor['kind'] = 'string', value: unknown = ''): ConfigFieldDescriptor =>
  ({ key, kind, value, defaultValue: value, source: 'db', uiHint: { label, tier } }) as ConfigFieldDescriptor;
const PERMISSION: ConfigNamespaceDescriptor = {
  namespace: 'permission',
  label: '权限档位',
  version: 1,
  fields: [
    { ...field('tier', '档位', 'common', 'enum', 'standard'), enumOptions: ['cautious', 'standard', 'hands-off'] },
    field('riskyToolPrefixes', '高风险工具前缀', 'common', 'string[]', ['mcp_']),
    field('authorizeTimeoutMs', '授权超时（ms）', 'advanced', 'number', 60000),
    field('questionTimeoutMs', '提问超时（ms）', 'advanced', 'number', 120000),
  ],
};
const EXECUTOR: ConfigNamespaceDescriptor = {
  namespace: 'executor',
  label: '执行器',
  version: 1,
  fields: [field('defaultTimeoutMs', '默认超时（ms）', 'common', 'number', 30000), field('allowPrefixes', '允许清单前缀', 'common', 'string[]', []), field('confineToWorkspace', '工作区限制', 'advanced', 'boolean', false)],
};
const SPEAKER_LOCK: ConfigNamespaceDescriptor = { namespace: 'speakerLock', label: '声纹锁', version: 1, fields: [{ ...field('mode', '工作模式', 'common', 'enum', 'off'), enumOptions: ['off', 'observe', 'enforce'] }] };
const MEMORY: ConfigNamespaceDescriptor = { namespace: 'memory', label: '记忆中心', version: 1, fields: [field('l1TokenBudget', 'L1 注入预算', 'common', 'number', 800)] };
// 「推送」那一组的命名空间由推送目标提供（ext/session-push）：换上假目标（demo-push），
// 断言对装没装目标两种发行同一套口径。
import { useFakeSessionPush } from './helpers/fakeSessionPush';

const restorePush = useFakeSessionPush();
afterAll(restorePush);

const REGISTRY = ['memory', 'foreground-memory', 'foreground-archive', 'recording', 'demo-push', 'wire-ledger', 'developer', 'otel', 'fork', 'permission', 'executor', 'speakerLock'].map((namespace) => ({ namespace }));
const sections = buildSettingsSections(REGISTRY, zh.settings);
const section = (key: string) => sections.find((candidate) => candidate.key === key)!;

function render(node: JSX.Element, info: AppInfo = INFO): string {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  client.setQueryData(APP_INFO_QUERY_KEY, info);
  for (const descriptor of [PERMISSION, EXECUTOR, SPEAKER_LOCK, MEMORY]) client.setQueryData(['config', descriptor.namespace], descriptor);
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useSettingsModal.setState({ open: false, target: null });
  useReadiness.setState({ open: false });
});

describe('数据与隐私', () => {
  it('dataLocationsOf：数据目录 / 配置文件（是否已创建）必出；日志有才出；家目录只在桌面客户端出；配置文件说明进解释面板', () => {
    const t = zh.about.locations;
    expect(dataLocationsOf(INFO, t).map((row) => row.key)).toEqual(['data', 'config']);
    expect(dataLocationsOf(INFO, t)[1]).toMatchObject({ label: t.configFile, path: INFO.configFile, exists: false });
    expect(dataLocationsOf(INFO, t)[1]!.help).toContain(t.configHint);
    expect(dataLocationsOf(DESKTOP, t).map((row) => row.key)).toEqual(['data', 'config', 'logs', 'home']);
  });

  it('数据位置行：路径在右（等宽只读）；浏览器里给「复制路径」、桌面客户端给「在访达中显示」；配置文件标已存在 / 尚未创建', () => {
    const t = zh.about.locations;
    const reveal = zh.desktop.reveal;
    const browser = render(<DataLocationRows />);
    expect(browser).toContain('data-key="location:data"');
    expect(browser).toContain(`title="${INFO.dataDir}"`);
    expect(browser).toContain(`aria-label="${t.copyPath}"`);
    for (const label of Object.values(reveal)) expect(browser).not.toContain(label);
    expect(browser).toContain(t.notCreated);
    expect(browser).not.toContain('data-key="location:home"');
    const desktop = render(<DataLocationRows />, DESKTOP);
    expect(desktop.match(new RegExp(reveal.mac, 'g'))).toHaveLength(4);
    expect(desktop).not.toContain(`aria-label="${t.copyPath}"`);
    expect(desktop).toContain(t.exists);
    expect(desktop).toContain('data-key="location:logs"');
    // 名称在左、路径在右
    expect(desktop.indexOf(t.dataDir)).toBeLessThan(desktop.indexOf(DESKTOP.dataDir));
  });

  it('数据位置行按桌面客户端所在系统措辞：Windows「在资源管理器中显示」、Linux「在文件管理器中打开」（不出 macOS 的访达）', () => {
    const reveal = zh.desktop.reveal;
    const windows = render(<DataLocationRows />, { ...DESKTOP, platform: 'win32', arch: 'x64', home: 'C:\\Users\\me' });
    expect(windows.match(new RegExp(reveal.windows, 'g'))).toHaveLength(4);
    expect(windows).not.toContain(reveal.mac);
    const linux = render(<DataLocationRows />, { ...DESKTOP, platform: 'linux', arch: 'x64', home: '/home/me' });
    expect(linux.match(new RegExp(reveal.linux, 'g'))).toHaveLength(4);
    expect(linux).not.toContain(reveal.mac);
    expect(linux).not.toContain(reveal.windows);
  });

  it('导出配置一行：下载直链 /api/v1/config/export（附件名固定），说明不在行里', () => {
    const html = render(<ConfigExportRow />);
    expect(html).toContain('data-key="config-export"');
    expect(html).toContain('href="/api/v1/config/export"');
    expect(html).toContain(`download="${CONFIG_EXPORT_FILENAME}"`);
    expect(html).toContain(zh.about.locations.exportConfig);
    expect(html).not.toContain(zh.about.locations.exportHint);
  });

  it('组面：顶部一行指引 → 记忆页设置抽屉；存档 / 录音 / 推送三组；数据位置、导出配置两块依次在后；记忆两面与 wire 台账不在这里', () => {
    const data = section('data');
    expect(data.available).toEqual(['foreground-archive', 'recording', 'demo-push']);
    const html = render(<DataPane section={data} sections={sections} />);
    expect(MEMORY_SETTINGS_HREF).toBe('/memory?settings=memory');
    expect(html.match(/class="cpm-settings-guide[" ]/g)).toHaveLength(1);
    expect(html).toContain('data-guide="memory-page"');
    expect(html).toContain(`href="${MEMORY_SETTINGS_HREF}"`);
    expect(html).toContain(zh.settings.modal.data.memoryGuide);
    for (const namespace of ['memory', 'foreground-memory', 'wire-ledger']) expect(html).not.toContain(`data-namespace="${namespace}"`);
    expect(html.indexOf('data-guide="memory-page"')).toBeLessThan(html.indexOf('data-namespace="foreground-archive"'));
    expect(html.indexOf('data-namespace="demo-push"')).toBeLessThan(html.indexOf('data-anchor="locations"'));
    expect(html.indexOf('data-anchor="locations"')).toBeLessThan(html.indexOf('data-anchor="export"'));
    expect(html).toContain(zh.about.locations.title);
    expect(html).toContain(zh.about.locations.exportTitle);
  });
});

describe('开发者', () => {
  it('buildInfoRowsOf / 构建信息块：提交 / 构建时间 / Node / 渠道 / 平台，值在右；空提交显示「—」', () => {
    expect(buildInfoRowsOf(INFO, zh.about.version, 'zh-CN').map((row) => [row.key, row.value])).toEqual([
      ['commit', 'c0ffee1'],
      ['builtAt', expect.stringMatching(/2026/)],
      ['node', 'v22.11.0'],
      ['channel', 'darwin-arm64'],
      ['platform', 'darwin-arm64'],
    ]);
    expect(buildInfoRowsOf({ ...INFO, commit: '' }, zh.about.version, 'zh-CN')[0]!.value).toBe('—');
    const html = render(<BuildInfoRows />);
    for (const key of ['commit', 'builtAt', 'node', 'channel', 'platform']) expect(html).toContain(`data-key="build:${key}"`);
    expect(html).toContain('c0ffee1');
    expect(html.indexOf(zh.about.version.commit)).toBeLessThan(html.indexOf('c0ffee1'));
  });

  it('组面：就绪中心一行指引在最前（不再内嵌就绪体检）；fork / wire 台账在开发者选项；构建信息块在最后', () => {
    const developer = section('diagnostics');
    expect(developer.available).toEqual(expect.arrayContaining(['developer', 'otel', 'fork', 'wire-ledger']));
    const html = render(<DiagnosticsPane section={developer} sections={sections} />);
    expect(html).not.toContain('cpm-settings-precheck');
    expect(html.match(/class="cpm-settings-guide[" ]/g)).toHaveLength(1);
    expect(html.indexOf('data-guide="readiness"')).toBeLessThan(html.indexOf('data-anchor="observe"'));
    expect(html.match(/data-key="page:/g)).toHaveLength(8);
    expect(html.indexOf('data-anchor="developer"')).toBeLessThan(html.indexOf('data-anchor="build"'));
    expect(html).toContain('data-namespace="fork"');
    expect(html).toContain('data-namespace="wire-ledger"');
    expect(html).toContain(zh.settings.modal.diagnostics.buildTitle);
    expect(html).toContain('data-key="build:commit"');
  });

  it('指引行的动作：关设置弹窗 + 打开就绪中心（两个浮层不叠着开）', () => {
    useSettingsModal.getState().openSettings({ group: 'diagnostics' });
    openReadinessFromSettings();
    expect(useSettingsModal.getState().open).toBe(false);
    expect(useReadiness.getState().open).toBe(true);
  });
});

describe('权限与安全', () => {
  it('三组依次：权限档位（档位一行 + 授权确认等常用行）/ 命令执行 / 声纹锁；高风险工具前缀不在主行，「高级设置（N）」整面、N 含它', () => {
    const permission = section('permission');
    expect(permission.available).toEqual(['permission', 'executor', 'speakerLock']);
    const html = render(<PermissionPane section={permission} sections={sections} />);
    expect(html.indexOf('data-namespace="permission"')).toBeLessThan(html.indexOf('data-namespace="executor"'));
    expect(html.indexOf('data-namespace="executor"')).toBeLessThan(html.indexOf('data-namespace="speakerLock"'));
    expect(html).toContain('data-key="tier"');
    expect(html).not.toContain('data-key="riskyToolPrefixes"');
    // 权限档位的「高级设置」：整面（tier=all）扣掉主行字段 → 高风险前缀 + 两个超时 = 3
    expect(html).toMatch(/data-namespace="permission" data-tier="all" data-count="3"/);
    // 命令执行的允许清单直接在本组编辑（不再是跳转行）
    expect(html).toContain('data-key="allowPrefixes"');
    expect(html).toContain('data-key="defaultTimeoutMs"');
    expect(html).not.toContain('data-key="allowlist"');
    expect(html).toContain(zh.settings.namespaces.executor);
    expect(html).toContain(zh.settings.namespaces.speakerLock);
  });
});

describe('「已移到某页」（页内家）', () => {
  it('MovedFieldNotice：页内家字段 →「『L1 注入预算』现在在「记忆」页管理」+「去记忆页」直达抽屉并定位；整面（不给字段）用短名；能力页字段照旧去能力页', () => {
    const notice = render(<MovedFieldNotice namespace="memory" field="l1TokenBudget" />);
    expect(notice).toContain(zh.settings.pageHome.moved('L1 注入预算', '记忆'));
    expect(notice).toContain(zh.settings.pageHome.go('记忆'));
    expect(notice).toContain('data-href="/memory?settings=memory&amp;settingsField=l1TokenBudget"');
    const pane = render(<MovedFieldNotice namespace="perception" />);
    expect(pane).toContain(zh.settings.pageHome.moved(zh.settings.namespaces.perception, '自动化'));
    expect(pane).toContain('data-href="/automation?tab=perception&amp;settings=perception"');
    const capability = render(<MovedFieldNotice namespace="o5-adapter" field="delegateTaskEnabled" />);
    expect(capability).toContain('data-href="/capabilities?tab=foreground#tool-delegate_task"');
    expect(capability).toContain(zh.settings.capabilityNotice.goCapabilities);
  });

  it('搜索结果行：页内家字段标「在「记忆」页」，路径行 = 功能页名 › 配置面短名', () => {
    const index = buildSearchIndex([MEMORY], buildSettingsSections([MEMORY], zh.settings), zh.settings, zh.shell.nav);
    const results = searchSettings(index, '注入预算');
    const html = render(<SettingsSearchResults query="注入预算" items={results.items} total={results.total} activeIndex={0} onPick={() => undefined} onHover={() => undefined} />);
    expect(html).toContain('data-where="page"');
    expect(html).toContain(zh.settings.search.where.page('记忆'));
    expect(html).toContain(`记忆 › ${zh.settings.namespaces.memory} · <code>memory.l1TokenBudget</code>`);
  });
});
