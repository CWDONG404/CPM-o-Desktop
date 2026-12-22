/**
 * 设置 › 系统提示词（PromptsPane）静态渲染：
 * - 语种切换列出 中文 / English / 自定义语种 +「添加语种」，默认选中按界面语言（中文界面 → 中文两行、英文界面 → English 两行、
 *   日文界面命中自定义 ja-JP → 自定义语种的编辑行）；老服务端（没有英文两键 / 自定义键）只有中文、没有「添加语种」；
 * - 内置语种两行：恒走「编辑文本」（空值也不出单行框）、值≠默认才有「恢复默认」、体检报了过期挂 StalePromptNotice；
 * - 任务模型提示词一行带「各语种共用」；预览跟随选中语种（data-locale）；
 * - 自定义语种行：留空标「沿用 <基准> 默认」、有内容标「已自定义」+「清空」；配置文件提供时控件禁用；
 * - 开发者组（原诊断组，10-16）：提示词预览的跳转行去掉（预览只在系统提示词组，旧锚点 ?g=prompt-preview 照旧直达）；
 *   组顶只留一行指引（就绪体检 → 就绪中心），原「MCP 服务与工具开关已移到能力页」那行改成 MCP 组解释面板里的附注；文案随界面语言。
 * 本仓库前端测试不带 DOM 环境：静态渲染 + QueryClientProvider（数据预先 setQueryData）；store 用 seedStore 播种。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

import { DiagnosticsPane } from '../src/components/settings/modal/panes/DiagnosticsPane';
import { closesSettingsModal } from '../src/components/settings/modal/SettingsModal';
import { PromptsPane } from '../src/components/settings/modal/panes/PromptsPane';
import { CustomLanguageRows } from '../src/components/settings/prompts/CustomLanguageRows';
import { GROUP_ALIASES, buildSettingsSections } from '../src/components/settings/settingsSections';
import { PRECHECK_QUERY_KEY } from '../src/hooks/useSetupChecklist';
import { useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { zhCN } from '../src/i18n/messages/zh-CN';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor, HealthPrecheckItem } from '../src/types/api';
import type { CustomPromptLanguage } from '../src/utils/promptLanguages';
import { seedStore } from './helpers/ssrStore';

const JA: CustomPromptLanguage = { locale: 'ja-JP', label: '日本語', base: 'en', taskPrompt: '', delegationContract: '' };
const FR: CustomPromptLanguage = { locale: 'fr', label: 'Français', base: 'zh-CN', taskPrompt: 'Bonjour', delegationContract: '' };

const text = (key: string, value: string, defaultValue: string, tier: ConfigFieldDescriptor['uiHint']['tier'] = 'common'): ConfigFieldDescriptor =>
  ({ key, kind: 'string', value, defaultValue, source: 'db', uiHint: { label: `${key} 标签`, tier } }) as ConfigFieldDescriptor;

function interaction(opts: { english?: boolean; custom?: CustomPromptLanguage[] | null; fromFile?: boolean } = {}): ConfigNamespaceDescriptor {
  const fields: ConfigFieldDescriptor[] = [
    text('voicePromptMode', 'on', 'on'),
    text('taskPrompt', '改过的中文任务提示词', '默认中文任务提示词'),
    text('delegationContract', '', '', 'advanced'),
  ];
  if (opts.english !== false) fields.push(text('taskPromptEn', 'Default English task prompt', 'Default English task prompt'), text('delegationContractEn', 'EN rules', 'EN rules', 'advanced'));
  if (opts.custom !== null) {
    fields.push({ key: 'customPromptLanguages', kind: 'json', value: opts.custom ?? [JA, FR], defaultValue: [], source: opts.fromFile === true ? 'file' : 'db', uiHint: { label: '自定义语种', tier: 'advanced' } } as ConfigFieldDescriptor);
  }
  return { namespace: 'interaction', label: '会话接入', version: 1, fields };
}
const BRAIN: ConfigNamespaceDescriptor = { namespace: 'brain', label: '任务模型', version: 1, fields: [text('systemPrompt', '后台提示词', '后台提示词')] };
const STALE: HealthPrecheckItem = {
  key: 'prompt-freshness',
  label: '提示词可能已过期',
  status: 'warn',
  detail: '服务端原文',
  prompts: [{ namespace: 'interaction', key: 'taskPrompt', label: '语音模型任务提示词', reasons: [{ kind: 'legacy-rule', rules: ['delegate-all-facts'] }] }],
};

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const sections = buildSettingsSections([interaction(), BRAIN], zhCN.settings);
const prompts = sections.find((section) => section.key === 'prompts')!;

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某一块（data-anchor）的 HTML。 */
function blockOf(html: string, anchor: string): string {
  const start = html.indexOf(`data-anchor="${anchor}"`);
  expect(start, anchor).toBeGreaterThan(-1);
  const next = html.indexOf('data-anchor="', start + 1);
  return next < 0 ? html.slice(start) : html.slice(start, next);
}

beforeEach(() => {
  client.clear();
  client.setQueryData(['config', 'interaction'], interaction());
  client.setQueryData(['config', 'brain'], BRAIN);
  client.setQueryData(PRECHECK_QUERY_KEY, { items: [] });
});

describe('PromptsPane', () => {
  it('中文界面：语种切换 中文 / English / 自定义 +「添加语种」；默认中文两行；任务模型一行「各语种共用」；预览按 zh-CN', () => {
    const zh = getMessages('zh-CN').settings.prompts;
    const html = render(<PromptsPane section={prompts} sections={sections} />);
    const language = blockOf(html, 'prompt-language');
    for (const label of ['中文', 'English', '日本語', 'Français']) expect(language, label).toContain(label);
    expect(language).toContain(zh.addLanguage);
    expect(language).toContain(zh.languageIntro);
    expect(language).toContain('data-key="customPromptLanguages"');
    const voice = blockOf(html, 'prompt-voice');
    expect(voice).toContain(zh.voiceTitle('中文'));
    expect(voice).toContain('data-key="taskPrompt"');
    expect(voice).toContain('data-key="delegationContract"');
    expect(voice).not.toContain('data-key="taskPromptEn"');
    const brain = blockOf(html, 'prompt-brain');
    expect(brain).toContain('data-key="systemPrompt"');
    expect(brain).toContain(zh.brainShared);
    expect(blockOf(html, 'prompt')).toContain('data-locale="zh-CN"');
  });

  it('内置语种行：恒走「编辑文本」（空的委派纪律也是）；改过的才有「恢复默认」；体检报了过期挂提醒（行内恢复默认让给提醒）', () => {
    const plain = blockOf(render(<PromptsPane section={prompts} sections={sections} />), 'prompt-voice');
    expect(plain.slice(plain.indexOf('data-key="taskPrompt"'), plain.indexOf('data-key="delegationContract"'))).toContain('cpm-cfg-restore');
    client.setQueryData(PRECHECK_QUERY_KEY, { items: [STALE] });
    const html = render(<PromptsPane section={prompts} sections={sections} />);
    const voice = blockOf(html, 'prompt-voice');
    const task = voice.slice(voice.indexOf('data-key="taskPrompt"'), voice.indexOf('data-key="delegationContract"'));
    expect(task).toContain(zh.settings.compact.editText);
    // 过期提醒自带「恢复默认」：行内不再重复出
    expect(task).toContain('data-field="interaction.taskPrompt"');
    expect(task).not.toContain('cpm-cfg-restore');
    const contract = voice.slice(voice.indexOf('data-key="delegationContract"'));
    expect(contract).toContain(zh.settings.compact.editText);
    expect(contract).not.toContain('<input');
    expect(contract).not.toContain('cpm-cfg-restore');
    expect(contract).not.toContain('cpm-stale-prompt-notice');
  });

  it('英文界面默认选 English（两行是英文两键，预览按 en-US）；日文界面命中自定义 ja-JP → 自定义语种的编辑行', () => {
    const english = render(<PromptsPane section={prompts} sections={sections} />, 'en');
    expect(blockOf(english, 'prompt-voice')).toContain('data-key="taskPromptEn"');
    expect(blockOf(english, 'prompt-voice')).toContain('data-key="delegationContractEn"');
    expect(blockOf(english, 'prompt')).toContain('data-locale="en-US"');
    const ja = getMessages('ja').settings.prompts;
    const japanese = render(<PromptsPane section={prompts} sections={sections} />, 'ja');
    const voice = blockOf(japanese, 'prompt-voice');
    expect(voice).toContain(ja.voiceTitle('日本語'));
    expect(voice).toContain('data-key="custom:label"');
    expect(voice).toContain('data-key="custom:taskPrompt"');
    expect(voice).toContain(ja.inherited('English'));
    expect(voice).toContain('ja-JP');
    expect(blockOf(japanese, 'prompt')).toContain('data-locale="ja-JP"');
  });

  it('老服务端（没有英文两键、没有自定义键）：只有中文，没有「添加语种」', () => {
    client.setQueryData(['config', 'interaction'], interaction({ english: false, custom: null }));
    const html = render(<PromptsPane section={prompts} sections={sections} />, 'en');
    const language = blockOf(html, 'prompt-language');
    expect(language).toContain('中文');
    expect(language).not.toContain('English</');
    expect(language).not.toContain(getMessages('en').settings.prompts.addLanguage);
    expect(blockOf(html, 'prompt-voice')).toContain('data-key="taskPrompt"');
  });
});

describe('CustomLanguageRows', () => {
  const zh = getMessages('zh-CN').settings.prompts;
  const noop = (): void => undefined;

  it('留空标「沿用 <基准> 默认」；有内容标「已自定义」+「清空」；标签只读显示；删除在最后', () => {
    const html = render(<CustomLanguageRows item={FR} readonly={false} saving={false} savedKey={null} onPatch={noop} onRemove={noop} />);
    const task = html.slice(html.indexOf('data-key="custom:taskPrompt"'), html.indexOf('data-key="custom:delegationContract"'));
    expect(task).toContain(zh.customized);
    expect(task).toContain(zh.clear);
    const contract = html.slice(html.indexOf('data-key="custom:delegationContract"'), html.indexOf('data-key="custom:remove"'));
    expect(contract).toContain(zh.inherited('中文'));
    expect(contract).not.toContain(zh.clear);
    expect(html).toContain('<code');
    expect(html.indexOf('data-key="custom:locale"')).toBeLessThan(html.indexOf('data-key="custom:remove"'));
    expect(html).toContain(zh.remove);
  });

  it('配置文件提供（readonly）：显示名 / 基准 / 编辑 / 删除都禁用', () => {
    const html = render(<CustomLanguageRows item={JA} readonly saving={false} savedKey="label" onPatch={noop} onRemove={noop} />);
    expect(html.match(/disabled=""/g)?.length ?? 0).toBeGreaterThanOrEqual(4);
    expect(html).toContain(zh.inherited('English'));
    // 刚保存的行闪「✓ 已保存」
    expect(html.slice(html.indexOf('data-key="custom:label"'), html.indexOf('data-key="custom:base"'))).toContain(getMessages('zh-CN').settings.compact.saved);
  });
});

describe('开发者组（原诊断组）', () => {
  it('不再有提示词预览的跳转行，也不内嵌预览面板：预览只在系统提示词组（旧锚点 ?g=prompt-preview 直达那里）', () => {
    const diagnostics = sections.find((section) => section.key === 'diagnostics')!;
    const html = render(<DiagnosticsPane section={diagnostics} sections={sections} />);
    expect(html).not.toContain('data-key="prompt-preview"');
    expect(html).not.toContain('data-anchor="prompt"');
    expect(html).not.toContain('cpm-settings-prompt-preview');
    expect(GROUP_ALIASES['prompt-preview']).toEqual({ section: 'prompts', anchor: 'prompt' });
  });

  it('组顶只有一行指引（就绪体检 → 打开就绪中心）；MCP 那行指引去掉（MCP 服务在能力页，附注进 MCP 组的解释面板）；文案随界面语言', () => {
    const diagnostics = sections.find((section) => section.key === 'diagnostics')!;
    const html = render(<DiagnosticsPane section={diagnostics} sections={sections} />);
    expect(html.match(/class="cpm-settings-guide[" ]/g)).toHaveLength(1);
    expect(html).toContain('data-guide="readiness"');
    expect(html).not.toContain('data-guide="mcp-moved"');
    expect(html).not.toContain('href="/capabilities?tab=mcp"');
    expect(html).toContain(zhCN.settings.modal.diagnostics.readinessGuide(zhCN.readiness.title));
    expect(html).toContain(zhCN.settings.modal.diagnostics.openReadiness(zhCN.readiness.title));
    // 指引行在观测页块之前
    expect(html.indexOf('data-guide="readiness"')).toBeLessThan(html.indexOf('data-anchor="observe"'));
    expect(closesSettingsModal('/capabilities?tab=mcp')).toBe(true);
    const en = getMessages('en');
    const english = render(<DiagnosticsPane section={diagnostics} sections={sections} />, 'en');
    const escaped = (value: string): string => value.replace(/"/g, '&quot;');
    expect(english).toContain(escaped(en.settings.modal.diagnostics.readinessGuide(en.readiness.title)));
    expect(english).toContain(escaped(en.settings.modal.diagnostics.openReadiness(en.readiness.title)));
  });
});

const zh = getMessages('zh-CN');
