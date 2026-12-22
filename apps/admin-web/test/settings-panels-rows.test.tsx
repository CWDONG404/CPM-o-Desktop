/**
 * 设置弹窗里改成「一行式」的老面板（名称在前 · 控件在后 · 说明进右侧解释面板）：
 * - PrecheckPanel：标题行（就绪体检 · 30 秒一次 · 刷新）+ 每项一行（状态点 + 名称 + 状态短词 + 「去处理 ›」整行可点；detail 不在行里）；
 * - PermissionPanel：权限档位一行 Segmented 三档（标准带「· 默认」），档位说明不在行里；配置文件锁定时禁用 + 锁；不再有「命令允许清单」跳转行（10-16：命令执行整组就在同一分组里）；
 * - LanguagePanel：显示语言一行（名称 + 当前生效 + 下拉），长说明不在行里；
 * - NamespaceGroupPane：标题行是 SettingRow（名称 + 测试连接 + 高级设置 ›），注册表描述 / 附注不在行里；lead / tail 插槽位置。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + MemoryRouter + QueryClientProvider（数据预先 setQueryData 进缓存）；store 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// store/settingsModal 载入时在 DEV 下会往 window 挂调试口：载入前摆一个最小的 window
vi.hoisted(() => {
  const noop = (): void => undefined;
  const g = globalThis as Record<string, unknown>;
  g.window ??= {
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout: (): number => 0,
    clearTimeout: noop,
    location: { protocol: 'http:', host: 'test.local', search: '' },
  };
});

import { LANGUAGE_ROW_KEY, LanguagePanel } from '../src/components/settings/LanguagePanel';
import * as permissionPanelModule from '../src/components/settings/PermissionPanel';
import { PERMISSION_TIER_KEY, PermissionPanel, permissionTierHelp } from '../src/components/settings/PermissionPanel';
import { PrecheckPanel, itemLabel, rowState } from '../src/components/settings/PrecheckPanel';
import { NamespaceGroupPane, groupHelpText } from '../src/components/settings/modal/NamespaceGroupPane';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsHelp } from '../src/store/settingsHelp';
import type { ConfigNamespaceDescriptor, HealthPrecheckItem } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');

const ITEMS: HealthPrecheckItem[] = [
  { key: 'o5-adapter', label: '语音模型', status: 'fail', detail: '未配置端点', action: { label: '去设置', href: '/settings?ns=o5-adapter&field=backendWsUrl' } },
  { key: 'brain', label: '任务模型', status: 'ok', detail: '连通 120ms' },
  { key: 'asr', label: 'ASR', status: 'ok', off: true, detail: '未启用', action: { label: '去开启', href: '/settings?ns=asr&field=enabled' } },
  { key: 'custom-x', label: '服务端标签', status: 'warn', detail: '有点慢' },
];

function permissionDescriptor(fromFile = false): ConfigNamespaceDescriptor {
  return {
    namespace: 'permission',
    label: '权限档位',
    version: 1,
    fields: [
      {
        key: 'tier',
        kind: 'enum',
        enumOptions: ['cautious', 'standard', 'hands-off'],
        defaultValue: 'standard',
        value: 'cautious',
        uiHint: { label: '权限档位', tier: 'common' },
        ...(fromFile ? { source: 'file' as const, sourceFile: '/etc/cpm.json' } : { source: 'db' as const }),
      },
      { key: 'authTimeoutSec', kind: 'number', defaultValue: 60, value: 60, uiHint: { label: '授权超时', help: '秒', tier: 'common' } },
    ],
  };
}

const DEMO: ConfigNamespaceDescriptor = {
  namespace: 'demo',
  label: '演示配置面',
  description: '这是一句配置面说明',
  checkable: true,
  version: 1,
  fields: [
    { key: 'enabled', kind: 'boolean', defaultValue: true, value: true, uiHint: { label: '启用', help: '总开关说明', tier: 'common' } },
    { key: 'timeoutMs', kind: 'number', defaultValue: 3000, value: 3000, uiHint: { label: '超时', tier: 'advanced' } },
  ],
};

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
client.setQueryData(PRECHECK_QUERY_KEY, { items: ITEMS });
client.setQueryData(['config', 'permission'], permissionDescriptor());
client.setQueryData(['config', 'demo'], DEMO);

function render(node: JSX.Element, locale: Locale = 'zh-CN', preference: 'auto' | Locale = locale): string {
  seedStore(useLocaleStore, { preference, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某一行的 HTML 片段（data-key 起到下一行）。 */
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  // 从行的根元素（data-key 之前最近的 <div class="cpm-row…"）起，到下一行的根元素止（行内的 cpm-row-main / cpm-row-ctl 后面跟的是 -，不算）
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const rest = html.slice(start);
  const next = /<div class="cpm-row[" ]/.exec(rest.slice(1));
  return next === null ? rest : rest.slice(0, next.index + 1);
}

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  seedStore(useSettingsHelp, { entry: null, fallback: null });
  client.setQueryData(['config', 'permission'], permissionDescriptor());
});

describe('PrecheckPanel（就绪体检）', () => {
  it('标题行 + 每项一行：状态点 / 文案包标签 / 状态短词 / 「去处理 ›」整行可点；detail 不在行里；off 按未开启；没文案的用服务端标签', () => {
    const html = render(<PrecheckPanel />);
    const head = rowOf(html, 'precheck');
    expect(head).toContain(zh.settings.precheck.title);
    expect(head).toContain(zh.settings.precheck.cadence);
    expect(head).toContain(`aria-label="${zh.settings.precheck.refresh}"`);
    const o5 = rowOf(html, 'o5-adapter');
    expect(o5).toContain('data-status="fail"');
    expect(o5).toContain('role="button"');
    expect(o5).toContain(zh.settings.precheck.labels['o5-adapter']);
    expect(o5).toContain(zh.common.status.fail);
    expect(o5).toContain('去设置');
    expect(o5).not.toContain('未配置端点');
    const brain = rowOf(html, 'brain');
    expect(brain).toContain('data-status="ok"');
    expect(brain).not.toContain('role="button"');
    expect(brain).not.toContain(zh.common.status.ok);
    expect(brain).not.toContain('连通 120ms');
    const asr = rowOf(html, 'asr');
    expect(asr).toContain('data-status="off"');
    expect(asr).toContain(zh.common.status.off);
    expect(asr).toContain('去开启');
    const custom = rowOf(html, 'custom-x');
    expect(custom).toContain('服务端标签');
    expect(custom).toContain('data-status="warn"');
    expect(custom).toContain(zh.common.status.warn);
    expect(custom).not.toContain('role="button"');
    // 名称在控件（去处理按钮）之前
    expect(o5.indexOf('cpm-row-label')).toBeLessThan(o5.indexOf('cpm-settings-precheck-action'));
    expect(rowState({ status: 'ok', off: true })).toBe('off');
    expect(rowState({ status: 'warn' })).toBe('warn');
    expect(itemLabel(zh, ITEMS[3]!)).toBe('服务端标签');
  });
});

describe('PermissionPanel（权限档位）', () => {
  it('一行 Segmented 三档，选中谨慎，标准带「· 默认」；名称在前；档位说明 / 副标题不在行里；没有「命令允许清单 › 去配允许清单」跳转行', () => {
    const html = render(<PermissionPanel />);
    const tier = rowOf(html, PERMISSION_TIER_KEY);
    expect(tier).toContain(`<span class="cpm-row-label">${zh.settings.permission.title}</span>`);
    expect(tier.indexOf('cpm-row-label')).toBeLessThan(tier.indexOf('ant-segmented'));
    const tiers = zh.common.permissionTiers;
    expect(tier).toContain(`title="${tiers.cautious.label}"`);
    expect(tier).toContain(`title="${tiers.standard.label} · ${zh.common.default}"`);
    expect(tier).toContain(`title="${tiers.handsOff.label}"`);
    const selectedAt = tier.indexOf('ant-segmented-item-selected');
    expect(tier.slice(selectedAt, tier.indexOf('</label>', selectedAt))).toContain(tiers.cautious.label);
    expect(tier).not.toContain('ant-segmented-disabled');
    expect(html).not.toContain(zh.settings.permission.subtitle);
    expect(html).not.toContain(tiers.cautious.detail);
    expect(html).not.toContain(zh.settings.permission.askFirstItems);
    // 只有档位这一行：跳转行（data-key=allowlist）与它的按钮、旧路径都没了
    expect(html.match(/<div class="cpm-row[" ]/g)).toHaveLength(1);
    expect(html).not.toContain('data-key="allowlist"');
    expect(html).not.toContain('cpm-permission-allowlist');
    expect(html).not.toContain('命令允许清单');
    expect(html).not.toContain('任务与工具');
    expect(permissionPanelModule).not.toHaveProperty('PERMISSION_ALLOWLIST_KEY');
    expect(permissionPanelModule).not.toHaveProperty('EXECUTOR_SETTINGS_QUERY');
    expect(zh.settings.permission).not.toHaveProperty('goAllowlist');
  });

  it('档位由配置文件提供：Segmented 禁用 + 名称旁锁（aria-label 指明文件）', () => {
    client.setQueryData(['config', 'permission'], permissionDescriptor(true));
    const html = render(<PermissionPanel />);
    const tier = rowOf(html, PERMISSION_TIER_KEY);
    expect(tier).toContain('ant-segmented-disabled');
    expect(tier).toContain('anticon-lock');
    expect(tier).toContain('/etc/cpm.json');
  });

  it('permissionTierHelp：副标题 + 每档「名称（confirm 标签）：说明」', () => {
    const tiers = [
      { label: '谨慎', tag: 'confirm=all', detail: '每次都问' },
      { label: '标准', tag: 'confirm=risky', detail: '只问对外发送' },
    ];
    expect(permissionTierHelp(tiers, zh.settings.permission)).toBe(`${zh.settings.permission.subtitle}\n谨慎（confirm=all）：每次都问\n标准（confirm=risky）：只问对外发送`);
  });
});

describe('LanguagePanel（显示语言）', () => {
  it('一行：名称「语言」在前、当前生效在名称旁、下拉在后；长说明不在行里；跟随系统时注明', () => {
    const html = render(<LanguagePanel />, 'zh-CN', 'auto');
    const row = rowOf(html, LANGUAGE_ROW_KEY);
    expect(row).toContain(`<span class="cpm-row-label">${zh.common.language.label}</span>`);
    expect(row).toContain(zh.settings.language.effectiveAuto('简体中文'));
    expect(row.indexOf('cpm-settings-language-effective')).toBeLessThan(row.indexOf('ant-select'));
    expect(html).not.toContain(zh.common.language.hint);
    expect(html).not.toContain('cpm-settings-language-card');
    const english = render(<LanguagePanel />, 'en');
    expect(english).toContain(getMessages('en').settings.language.effective('English'));
    expect(english).not.toMatch(/[一-鿿]/);
  });
});

describe('NamespaceGroupPane（分组标题行）', () => {
  it('标题行是 SettingRow：名称 + 测试连接 + 高级设置（N）›；描述 / 附注不在行里；lead 在紧凑行之前、tail 在之后', () => {
    const html = render(<NamespaceGroupPane groups={[{ namespace: 'demo', note: '一条附注', lead: <div data-testid="lead" />, tail: <div data-testid="tail" /> }]} />);
    const head = rowOf(html, 'group:demo');
    expect(head).toContain('cpm-settings-group-head');
    expect(head).toContain('<span class="cpm-row-label">演示配置面</span>');
    expect(head).toContain(zh.common.testConnection);
    expect(head).toContain(zh.settings.compact.advanced(1));
    expect(html).not.toContain('这是一句配置面说明');
    expect(html).not.toContain('一条附注');
    expect(html).not.toContain('总开关说明');
    expect(html.indexOf('data-testid="lead"')).toBeLessThan(html.indexOf('data-key="enabled"'));
    expect(html.indexOf('data-key="enabled"')).toBeLessThan(html.indexOf('data-testid="tail"'));
    expect(groupHelpText('a', 'b')).toBe('a\n\nb');
    expect(groupHelpText('a', undefined)).toBe('a');
    expect(groupHelpText(undefined, undefined)).toBe('');
  });
});
