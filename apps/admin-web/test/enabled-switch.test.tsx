/**
 * 插件级「启用」开关（components/settings/compact/enabledSwitch.ts + ConfirmOffSwitch.tsx，IA 1015 · 08-02 / 08-03 / 08-04）：
 * - 识别：键 enabled 且标签是通用的「启用」/「启用（危险）」（当前语言 / en 回落 / 中文原文三种形态）；标签自带对象名的不动；
 * - 行名：「启用 + 组名」（中文遇到拉丁开头的组名加空格）；危险开关「启用 + 组名（危险）」；权限面专名「启用授权确认」；
 * - 关闭确认：危险开关正文 = 注册表说明（为空用通用一句）；授权确认说明「所有工具都不再询问，等同放手档」；普通开关不确认；
 * - 覆盖层一致性：注册表通用标签（docs/config-reference.md 里 enabled 行的中文标签）在五种语言覆盖层里都翻成该语言的 bare / danger，
 *   否则前端认不出来；
 * - 静态渲染：数据分发 / 会话接入 / 权限的开关在行里是「启用 + 组名」+ 确认开关，行内不出后果说明；普通开关是原生 Switch；
 * - 组名「会话接入」不再带「与提示词」（提示词已迁到「系统提示词」组）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { CompactNamespaceRows } from '../src/components/settings/compact/CompactNamespaceRows';
import { enabledKindOf, enabledSwitchOf } from '../src/components/settings/compact/enabledSwitch';
import { getConfigOverlay } from '../src/i18n/config';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

const zh = getMessages('zh-CN');
const en = getMessages('en');
const FORK_HELP = '⚠️ 主链路开关：关闭后所有订阅者（含语音模型 copy#1）都收不到流——听说能力随之断供。仅消融演练用，二次确认后再关。';

function enabled(label: string, help?: string): ConfigFieldDescriptor {
  return { key: 'enabled', kind: 'boolean', defaultValue: true, value: true, uiHint: { label, tier: 'common', ...(help !== undefined ? { help } : {}) } };
}

function descriptor(namespace: string, label: string, field: ConfigFieldDescriptor): ConfigNamespaceDescriptor {
  return { namespace, label, checkable: false, version: 1, fields: [field] };
}

describe('enabledKindOf / enabledSwitchOf', () => {
  it('识别通用标签：中文原文 / en 回落 / 当前语言；键不是 enabled、标签自带对象名的都不算', () => {
    const t = zh.settings.compact.enabledSwitch;
    expect(enabledKindOf(enabled('启用'), t)).toBe('bare');
    expect(enabledKindOf(enabled('启用（危险）'), t)).toBe('danger');
    expect(enabledKindOf(enabled('Enabled'), t)).toBe('bare');
    expect(enabledKindOf(enabled('有効（危険）'), getMessages('ja').settings.compact.enabledSwitch)).toBe('danger');
    expect(enabledKindOf(enabled('启用委派路由器'), t)).toBeUndefined();
    expect(enabledKindOf(enabled('显示桌宠'), t)).toBeUndefined();
    expect(enabledKindOf({ ...enabled('启用'), key: 'speakerEnabled' }, t)).toBeUndefined();
  });

  it('普通开关：「启用 + 组名」、不确认；中文遇拉丁开头的组名加空格；拿不到组名时不改名', () => {
    expect(enabledSwitchOf('memory', enabled('启用'), '记忆中心', zh)).toEqual({ label: '启用记忆中心' });
    expect(enabledSwitchOf('mcp', enabled('启用'), 'MCP 服务', zh)?.label).toBe('启用 MCP 服务');
    expect(enabledSwitchOf('memory', enabled('Enabled'), 'Memory center', en)).toEqual({ label: 'Enable Memory center' });
    expect(enabledSwitchOf('memory', enabled('启用'), undefined, zh)).toEqual({ label: '启用' });
    expect(enabledSwitchOf('brain-router', enabled('启用委派路由器'), '委派路由器', zh)).toBeUndefined();
  });

  it('危险开关：「启用 + 组名（危险）」+ 关闭确认，正文是注册表说明（后果）；说明为空用通用一句', () => {
    const fork = enabledSwitchOf('fork', enabled('启用（危险）', FORK_HELP), '数据分发', zh);
    expect(fork?.label).toBe('启用数据分发（危险）');
    expect(fork?.confirmOff).toEqual({ title: '确定关闭「数据分发」？', description: FORK_HELP, okText: zh.settings.compact.enabledSwitch.offOk });
    const bare = enabledSwitchOf('rule-gate', enabled('启用（危险）'), '输入过滤与自动触发', zh);
    expect(bare?.confirmOff?.description).toBe(zh.settings.compact.enabledSwitch.offFallback);
  });

  it('权限：专名「启用授权确认」，关闭确认说明等同「放手」档（档位名按当前语言）', () => {
    const permission = enabledSwitchOf('permission', enabled('启用'), '权限档位', zh);
    expect(permission?.label).toBe('启用授权确认');
    expect(permission?.confirmOff?.title).toBe('关闭授权确认？');
    expect(permission?.confirmOff?.description).toContain('所有工具都不再询问');
    expect(permission?.confirmOff?.description).toContain(`「${zh.common.permissionTiers.handsOff.label}」`);
    const ko = getMessages('ko');
    expect(enabledSwitchOf('permission', enabled('활성화'), 'x', ko)?.confirmOff?.description).toContain(ko.common.permissionTiers.handsOff.label);
  });
});

/** config-reference.md 里 enabled 行的中文标签：`| \`enabled\` | boolean | … | 档位 | 标签：说明 |`。 */
function referenceEnabledLabels(): Map<string, string> {
  const lines = fs.readFileSync(path.resolve(__dirname, '../../../docs/config-reference.md'), 'utf8').split('\n');
  const labels = new Map<string, string>();
  let namespace: string | undefined;
  for (const line of lines) {
    const heading = /^## `([^`]+)`\s*$/.exec(line);
    if (heading) namespace = heading[1];
    const row = /^\| `enabled` \| boolean \| [^|]+ \| [^|]+ \| ([^：|]+)：/.exec(line);
    if (row && namespace !== undefined) labels.set(namespace, row[1]!.trim());
  }
  return labels;
}

describe('覆盖层与通用标签一致（否则认不出来）', () => {
  const labels = referenceEnabledLabels();
  it('数据源自检：参考文档里有通用「启用」与三处「启用（危险）」', () => {
    expect([...labels.values()].filter((label) => label === '启用').length).toBeGreaterThan(10);
    expect([...labels.entries()].filter(([, label]) => label === '启用（危险）').map(([ns]) => ns).sort()).toEqual(['fork', 'interaction', 'rule-gate']);
  });
  for (const locale of LOCALES.filter((one) => one !== 'zh-CN')) {
    it(`${locale}：注册表通用标签的覆盖层译文 = 文案包 bare / danger`, () => {
      const overlay = getConfigOverlay(locale);
      const text = getMessages(locale).settings.compact.enabledSwitch;
      for (const [namespace, label] of labels) {
        const translated = overlay?.fields[`${namespace}.enabled`]?.label;
        if (label === '启用') expect(translated, `${locale} ${namespace}`).toBe(text.bare);
        if (label === '启用（危险）') expect(translated, `${locale} ${namespace}`).toBe(text.danger);
      }
    });
  }
});

describe('静态渲染', () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(['config', 'fork'], descriptor('fork', '数据分发', enabled('启用（危险）', FORK_HELP)));
  client.setQueryData(['config', 'interaction'], descriptor('interaction', '会话接入', enabled('启用（危险）', '⚠️ 主链路开关')));
  client.setQueryData(['config', 'permission'], descriptor('permission', '权限档位', enabled('启用', '插件级开关')));
  client.setQueryData(['config', 'memory'], descriptor('memory', '记忆中心', enabled('启用', '插件级开关')));
  const render = (namespace: string): string =>
    renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <CompactNamespaceRows namespace={namespace} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  beforeEach(() => seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' }));

  it('危险开关 / 授权确认：行名带对象、控件是确认开关；后果说明不在行里', () => {
    const fork = render('fork');
    expect(fork).toContain('<span class="cpm-row-label">启用数据分发（危险）</span>');
    expect(fork).toContain('cpm-cfg-confirm-switch');
    expect(fork).not.toContain('听说能力随之断供');
    // 组名走设置短名：interaction →「会话接入」
    expect(render('interaction')).toContain('<span class="cpm-row-label">启用会话接入（危险）</span>');
    const permission = render('permission');
    expect(permission).toContain('<span class="cpm-row-label">启用授权确认</span>');
    expect(permission).toContain('cpm-cfg-confirm-switch');
    expect(permission).not.toContain('所有工具都不再询问');
  });

  it('普通开关：行名「启用 + 组名」、原生 Switch，不带确认', () => {
    const memory = render('memory');
    expect(memory).toContain('<span class="cpm-row-label">启用记忆中心</span>');
    expect(memory).toContain('ant-switch');
    expect(memory).not.toContain('cpm-cfg-confirm-switch');
  });
});

describe('组名「会话接入」', () => {
  it('六语都不再带「提示词」（提示词在「系统提示词」组）', () => {
    expect(zh.settings.namespaces.interaction).toBe('会话接入');
    for (const locale of LOCALES) expect(getMessages(locale).settings.namespaces.interaction, locale).not.toMatch(/提示词|prompt|プロンプト|프롬프트|промпт/i);
  });
});
