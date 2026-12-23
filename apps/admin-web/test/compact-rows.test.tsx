/**
 * 紧凑配置行 + 二级「高级设置」弹窗（components/settings/compact/*）：
 * - 行结构（SettingRow 形态）：名称在控件之前、说明不在行内（只发布到右侧解释面板）；kind / 档位 / 来源以类名带在行上；控件按 kind 映射（controlKindOf）；
 * - 过滤：tier common / advanced / all、showLocked、only（按给定顺序、不按档位）/ exclude / hidden（capabilityHomes 的真实隐藏键）、
 *   visibleWhen、搜索 filter（标签 / 说明 / 键名，不区分大小写）、空结果文案；
 * - 只读：锁定项 / 配置文件来源 → 控件禁用或只读文本 + 锁图标（aria-label = 锁定原因 / 配置文件提示）；
 * - secret：未设置 placeholder=「未设置」、已设置显示 masked + 「清除」；
 * - 解释面板内容纯函数 fieldHelpMeta（键 / 默认值 / 来源 / 档位）/ fieldHelpText（说明 + 锁定原因 + 文件提示）/ defaultValueText；
 * - 保存判定纯函数 nextValueOf / shouldSaveOnBlur / parseJsonDraft / readonlyTextOf；卡片计数 offCardCount；
 * - AdvancedSettingsLink（给 count / 自算 count / 0 不渲染 / label 覆盖）与 AdvancedSettingsBody（标题后缀 / 搜索框 / 右栏侧边解释面板 / 测试连接；不再有底部说明条）；
 * - 六语各渲染一次不抛错、无 undefined。
 * 本仓库前端测试不带 DOM 环境：静态渲染（renderToStaticMarkup）+ MemoryRouter + QueryClientProvider（配置面预先 setQueryData 进缓存）。
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it } from 'vitest';
import { AdvancedSettingsLink } from '../src/components/settings/compact/AdvancedSettingsLink';
import { AdvancedSettingsBody, advancedModalTitle, advancedPaneHelp } from '../src/components/settings/compact/AdvancedSettingsModal';
import { CONTROL_WIDTH, defaultValueText, fieldHelpMeta, fieldHelpText } from '../src/components/settings/compact/CompactFieldRow';
import { CompactNamespaceRows } from '../src/components/settings/compact/CompactNamespaceRows';
import { compactRowsOf, controlKindOf, matchesFilter, nextValueOf, offCardCount, parseJsonDraft, readonlyTextOf, shouldSaveOnBlur, toCompactRow } from '../src/components/settings/compact/compactModel';
import { CompactNamespaceRows as CompactFromIndex, SettingRow as RowFromIndex, advancedFieldCount, useAdvancedSettings, useSettingsHelp as HelpFromIndex } from '../src/components/settings/compact';
import { SettingRow } from '../src/components/settings/compact/SettingRow';
import { LOCALES, useLocaleStore, type Locale } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { useSettingsHelp } from '../src/store/settingsHelp';
import type { ConfigFieldDescriptor, ConfigFieldKind, ConfigNamespaceDescriptor } from '../src/types/api';
import { seedStore } from './helpers/ssrStore';

type Hint = ConfigFieldDescriptor['uiHint'];

function field(key: string, value: unknown, extra: Partial<Omit<ConfigFieldDescriptor, 'uiHint'>> & Partial<Hint> = {}): ConfigFieldDescriptor {
  const { label, help, tier, lockReason, secret, visibleWhen, ...rest } = extra;
  const uiHint: Hint = { label: label ?? key, tier: tier ?? 'common' };
  if (help !== undefined) uiHint.help = help;
  if (lockReason !== undefined) uiHint.lockReason = lockReason;
  if (secret !== undefined) uiHint.secret = secret;
  if (visibleWhen !== undefined) uiHint.visibleWhen = visibleWhen;
  return {
    key,
    kind: typeof value === 'boolean' ? 'boolean' : typeof value === 'number' ? 'number' : 'string',
    defaultValue: value,
    value,
    uiHint,
    ...rest,
  };
}

const DEMO: ConfigNamespaceDescriptor = {
  namespace: 'demo',
  label: '演示配置面',
  description: '这是一句配置面说明',
  checkable: true,
  version: 2,
  fields: [
    field('enabled', true, { label: '启用', help: '总开关说明' }),
    field('endpoint', 'http://x:1', { label: 'Endpoint', help: '服务地址' }),
    field('apiKey', { set: false, masked: '' }, { kind: 'secret', label: 'API Key', help: '鉴权密钥', secret: true }),
    field('token', { set: true, masked: 'sk-***abc' }, { kind: 'secret', label: 'Token', secret: true }),
    field('mode', 'fast', { kind: 'enum', enumOptions: ['fast', 'slow'], label: '模式', help: '快或慢' }),
    field('timeoutMs', 3000, { tier: 'advanced', label: '超时', help: '毫秒数' }),
    field('tags', ['a', 'b'], { kind: 'string[]', tier: 'advanced', label: '标签' }),
    field('policy', { a: 1 }, { kind: 'json', tier: 'advanced', label: '策略', help: 'JSON 结构' }),
    field('protocol', 'v3', { tier: 'locked', label: '协议', lockReason: '协议契约锁定' }),
    field('fromFile', 'file-value', { source: 'file', sourceFile: '/etc/cpm/config.json', label: '文件项', help: '来自文件' }),
    field('provider', 'local', { kind: 'enum', enumOptions: ['local', 'external'], label: '方式' }),
    field('externalUrl', '', { label: '外部地址', visibleWhen: { key: 'provider', equals: ['external'] } }),
    field('fileSwitch', false, { source: 'file', sourceFile: '/etc/cpm/config.json', tier: 'advanced', label: '文件开关' }),
  ],
};

/** 真实 namespace：delegateTaskEnabled / showCardEnabled 在 capabilityHomes 隐藏表里（归能力页管）。 */
const O5: ConfigNamespaceDescriptor = {
  namespace: 'o5-adapter',
  label: '前台语音模型',
  version: 1,
  fields: [
    field('backendWsUrl', 'wss://h', { label: '端点' }),
    field('backendToken', { set: false, masked: '' }, { kind: 'secret', label: 'Token', secret: true }),
    field('delegateTaskEnabled', true, { label: '委派任务' }),
    field('showCardEnabled', true, { label: '卡片' }),
    field('dialect', 'semantic-v5', { kind: 'enum', enumOptions: ['semantic-v5', 'gpt-live'], label: '协议' }),
    field('checkpointProfileId', '', { tier: 'advanced', label: '配方' }),
    field('nonSpokenScheduling', 'x', { tier: 'locked', label: '非口播调度', lockReason: '训练锁定' }),
  ],
};

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
client.setQueryData(['config', 'demo'], DEMO);
client.setQueryData(['config', 'o5-adapter'], O5);

function render(node: JSX.Element, locale: Locale = 'zh-CN'): string {
  seedStore(useLocaleStore, { preference: locale, locale });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

/** 某一行的 HTML 片段（data-key 起到下一行 / 容器结束；行的 class 属性在 data-key 之前，所以下一行以 class="cpm-row 开头）。 */
function rowOf(html: string, key: string): string {
  const at = html.indexOf(`data-key="${key}"`);
  expect(at, key).toBeGreaterThan(-1);
  // 从行的根元素（data-key 之前最近的 <div class="cpm-row…"）起，到下一行的根元素止（行内的 cpm-row-main / cpm-row-ctl 后面跟的是 -，不算）
  const start = html.lastIndexOf('<div class="cpm-row', at);
  const rest = html.slice(start);
  const next = /<div class="cpm-row[" ]/.exec(rest.slice(1));
  return next === null ? rest : rest.slice(0, next.index + 1);
}

const keysOf = (html: string): string[] => [...html.matchAll(/data-key="([^"]+)"/g)].map((match) => match[1]!);

const zh = getMessages('zh-CN');

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
  useAdvancedSettings.setState({ target: null });
  seedStore(useSettingsHelp, { entry: null, fallback: null });
});

describe('controlKindOf / 保存判定纯函数', () => {
  it('7 种 kind → 控件一一对应；控件宽度按规范（Select 180 / InputNumber 120 / Input · Password · tags 280）', () => {
    const expected: Record<ConfigFieldKind, string> = { boolean: 'switch', enum: 'select', number: 'number', string: 'text', secret: 'secret', 'string[]': 'tags', json: 'json' };
    for (const [kind, control] of Object.entries(expected)) expect(controlKindOf(kind as ConfigFieldKind)).toBe(control);
    expect(CONTROL_WIDTH).toEqual({ select: 180, number: 120, text: 280, secret: 280, tags: 280 });
  });
  it('nextValueOf：number 清空不提交、tags 去空白项、secret 空串不提交、switch / select / text 原样', () => {
    expect(nextValueOf('number', null)).toBeUndefined();
    expect(nextValueOf('number', 12)).toBe(12);
    expect(nextValueOf('tags', [' a ', '', 'b'])).toEqual(['a', 'b']);
    expect(nextValueOf('secret', '')).toBeUndefined();
    expect(nextValueOf('secret', 'sk-1')).toBe('sk-1');
    expect(nextValueOf('switch', false)).toBe(false);
    expect(nextValueOf('select', 'slow')).toBe('slow');
    expect(nextValueOf('text', '')).toBe('');
    expect(nextValueOf('json', { a: 1 })).toEqual({ a: 1 });
  });
  it('shouldSaveOnBlur：草稿没动不发、值没变不发、变了才发；secret 有输入就发、没输入绝不发', () => {
    expect(shouldSaveOnBlur('text', undefined, 'a')).toBe(false);
    expect(shouldSaveOnBlur('text', 'a', 'a')).toBe(false);
    expect(shouldSaveOnBlur('text', 'b', 'a')).toBe(true);
    expect(shouldSaveOnBlur('number', null, 3)).toBe(false);
    expect(shouldSaveOnBlur('number', 4, 3)).toBe(true);
    expect(shouldSaveOnBlur('tags', ['a', 'b'], ['a', 'b'])).toBe(false);
    expect(shouldSaveOnBlur('tags', ['a'], ['a', 'b'])).toBe(true);
    expect(shouldSaveOnBlur('secret', '', { set: true, masked: 'x' })).toBe(false);
    expect(shouldSaveOnBlur('secret', 'new', { set: true, masked: 'x' })).toBe(true);
  });
  it('parseJsonDraft / readonlyTextOf / matchesFilter', () => {
    expect(parseJsonDraft('{"a":1}')).toEqual({ value: { a: 1 } });
    expect(parseJsonDraft('{oops').error).toBeTypeOf('string');
    const text = { unset: '未设置', on: '已启用', off: '已停用' };
    expect(readonlyTextOf(DEMO.fields[3]!, text)).toBe('sk-***abc');
    expect(readonlyTextOf(DEMO.fields[2]!, text)).toBe('未设置');
    expect(readonlyTextOf(DEMO.fields[0]!, text)).toBe('已启用');
    expect(readonlyTextOf(DEMO.fields[7]!, text)).toBe('{"a":1}');
    expect(readonlyTextOf(DEMO.fields[1]!, text)).toBe('http://x:1');
    expect(matchesFilter(DEMO.fields[1]!, 'ENDPOINT')).toBe(true);
    expect(matchesFilter(DEMO.fields[1]!, '服务地址')).toBe(true);
    expect(matchesFilter(DEMO.fields[5]!, 'timeoutms')).toBe(true);
    expect(matchesFilter(DEMO.fields[5]!, '  ')).toBe(true);
    expect(matchesFilter(DEMO.fields[5]!, 'nope')).toBe(false);
  });
});

describe('解释面板内容纯函数', () => {
  it('fieldHelpMeta：键 / 默认值 / 来源（配置文件带路径 · 设置页 · 默认）/ 档位', () => {
    expect(fieldHelpMeta('demo', DEMO.fields[1]!, zh.settings.compact, zh.common)).toEqual([
      { label: '键', value: 'demo.endpoint' },
      { label: '默认值', value: 'http://x:1' },
      { label: '来源', value: '默认' },
      { label: '档位', value: '常用' },
    ]);
    const fromFile = fieldHelpMeta('demo', DEMO.fields[9]!, zh.settings.compact, zh.common);
    expect(fromFile[2]).toEqual({ label: '来源', value: '配置文件 · /etc/cpm/config.json' });
    expect(fieldHelpMeta('demo', { ...DEMO.fields[0]!, source: 'db' }, zh.settings.compact, zh.common)[2]).toEqual({ label: '来源', value: '设置页' });
    expect(fieldHelpMeta('demo', DEMO.fields[8]!, zh.settings.compact, zh.common)[3]).toEqual({ label: '档位', value: '锁定' });
    expect(fieldHelpMeta('demo', DEMO.fields[5]!, zh.settings.compact, zh.common)[3]).toEqual({ label: '档位', value: '高级' });
  });
  it('defaultValueText：布尔给已启用 / 已停用、空串给（空）、secret 给未设置、JSON 单行并截断', () => {
    const text = { on: '已启用', off: '已停用', none: '（空）', unset: '未设置' };
    expect(defaultValueText(DEMO.fields[0]!, text)).toBe('已启用');
    expect(defaultValueText({ kind: 'boolean', defaultValue: false }, text)).toBe('已停用');
    expect(defaultValueText({ kind: 'string', defaultValue: '' }, text)).toBe('（空）');
    expect(defaultValueText({ kind: 'secret', defaultValue: 'x' }, text)).toBe('未设置');
    expect(defaultValueText({ kind: 'json', defaultValue: { a: 1 } }, text)).toBe('{"a":1}');
    expect(defaultValueText({ kind: 'string', defaultValue: 'x'.repeat(100) }, text)).toHaveLength(81);
    expect(defaultValueText({ kind: 'number', defaultValue: undefined }, text)).toBe('（空）');
  });
  it('fieldHelpText：说明 + 锁定原因 + 配置文件提示按行拼；都没有为空串', () => {
    const line = (reason: string): string => `锁定原因：${reason}`;
    expect(fieldHelpText(toCompactRow(DEMO.fields[0]!), line)).toBe('总开关说明');
    expect(fieldHelpText(toCompactRow(DEMO.fields[8]!), line)).toBe('锁定原因：协议契约锁定');
    expect(fieldHelpText(toCompactRow(DEMO.fields[9]!), line)).toBe('来自文件\n由 /etc/cpm/config.json 提供；配置文件优先于设置页，改文件后重启生效');
    expect(fieldHelpText(toCompactRow(DEMO.fields[6]!), line)).toBe('');
  });
  it('advancedPaneHelp：侧边面板的兜底 = 配置面标题 + 说明；没说明只给标题；配置面未加载为 null', () => {
    expect(advancedPaneHelp({ label: '面', description: '说明' })).toEqual({ title: '面', text: '说明' });
    expect(advancedPaneHelp({ label: '面', description: '' })).toEqual({ title: '面' });
    expect(advancedPaneHelp({ label: '面' })).toEqual({ title: '面' });
    expect(advancedPaneHelp(undefined)).toBeNull();
  });
});

describe('compactRowsOf 过滤', () => {
  const keys = (rows: ReturnType<typeof compactRowsOf>): string[] => rows.map((row) => row.field.key);
  it('tier common：只有常用档、不带锁定；visibleWhen 不满足的不出', () => {
    expect(keys(compactRowsOf(DEMO))).toEqual(['enabled', 'endpoint', 'apiKey', 'token', 'mode', 'fromFile', 'provider']);
  });
  it('tier advanced：高级档 + 锁定档（锁定排末尾）；showLocked=false 去掉锁定', () => {
    expect(keys(compactRowsOf(DEMO, { tier: 'advanced' }))).toEqual(['timeoutMs', 'tags', 'policy', 'fileSwitch', 'protocol']);
    expect(keys(compactRowsOf(DEMO, { tier: 'advanced', showLocked: false }))).toEqual(['timeoutMs', 'tags', 'policy', 'fileSwitch']);
  });
  it('tier all：常用 + 高级（descriptor 顺序）+ 锁定在末尾；common 也可显式 showLocked', () => {
    expect(keys(compactRowsOf(DEMO, { tier: 'all' }))).toEqual(['enabled', 'endpoint', 'apiKey', 'token', 'mode', 'timeoutMs', 'tags', 'policy', 'fromFile', 'provider', 'fileSwitch', 'protocol']);
    expect(keys(compactRowsOf(DEMO, { tier: 'common', showLocked: true }))).toContain('protocol');
  });
  it('only 按给定顺序、不按档位；exclude / hidden 扣掉；filter 匹配标签 / 说明 / 键名', () => {
    expect(keys(compactRowsOf(DEMO, { only: ['protocol', 'enabled', 'nope', 'timeoutMs'] }))).toEqual(['protocol', 'enabled', 'timeoutMs']);
    expect(keys(compactRowsOf(DEMO, { tier: 'all', exclude: ['enabled', 'protocol'], hidden: ['endpoint'] }))).not.toEqual(expect.arrayContaining(['enabled', 'protocol', 'endpoint']));
    expect(keys(compactRowsOf(DEMO, { tier: 'all', filter: '说明' }))).toEqual(['enabled']);
    expect(keys(compactRowsOf(DEMO, { tier: 'all', filter: 'TIMEOUT' }))).toEqual(['timeoutMs']);
    expect(keys(compactRowsOf(DEMO, { tier: 'all', filter: '协议' }))).toEqual(['protocol']);
    expect(compactRowsOf(DEMO, { tier: 'all', filter: '不存在' })).toEqual([]);
    expect(compactRowsOf(undefined)).toEqual([]);
  });
  it('visibleWhen 满足时出现；只读标记：锁定 / 配置文件', () => {
    const external = { ...DEMO, fields: DEMO.fields.map((candidate) => (candidate.key === 'provider' ? { ...candidate, value: 'external' } : candidate)) };
    expect(keys(compactRowsOf(external))).toContain('externalUrl');
    const rows = compactRowsOf(DEMO, { tier: 'all' });
    expect(rows.find((row) => row.field.key === 'protocol')).toMatchObject({ locked: true, fromFile: false, readonly: true, control: 'text' });
    expect(rows.find((row) => row.field.key === 'fromFile')).toMatchObject({ locked: false, fromFile: true, readonly: true });
    expect(rows.find((row) => row.field.key === 'enabled')).toMatchObject({ readonly: false, control: 'switch' });
  });
  it('offCardCount / advancedFieldCount：扣卡上字段与能力页隐藏项', () => {
    expect(offCardCount(O5, ['backendWsUrl', 'backendToken'])).toBe(3);
    expect(offCardCount(undefined, [])).toBe(0);
    expect(advancedFieldCount(O5, { exclude: ['backendWsUrl'] })).toBe(2);
  });
});

describe('CompactNamespaceRows 静态渲染（名称在前 · 控件在后 · 说明不在行里）', () => {
  const html = render(<CompactNamespaceRows namespace="demo" tier="all" />);
  it('boolean 行：名称在 Switch 之前；行内没有说明文字；kind / 档位 / 来源以类名带在行上', () => {
    const row = rowOf(html, 'enabled');
    expect(row).toContain('cpm-cfg-kind-boolean');
    expect(row).toContain('cpm-cfg-tier-common');
    expect(row).toContain('cpm-cfg-source-default');
    const labelAt = row.indexOf('cpm-row-label');
    const switchAt = row.indexOf('ant-switch');
    expect(labelAt).toBeGreaterThan(-1);
    expect(labelAt).toBeLessThan(switchAt);
    // 光秃秃的「启用」补上对象名（IA 1015 · 08-02）：「启用 + 组名」，组名没有短名时用注册表 label
    expect(row).toContain('<span class="cpm-row-label">启用演示配置面</span>');
    expect(row).not.toContain('总开关说明');
    expect(row).toContain('ant-switch-small');
    expect(row).toContain('ant-switch-checked');
    // 整段都没有说明文字（说明只在悬停时进解释面板）
    for (const help of ['总开关说明', '服务地址', '鉴权密钥', '快或慢', '毫秒数', 'JSON 结构']) expect(html).not.toContain(help);
  });
  it('各 kind 的控件：enum Select / number InputNumber / string Input / string[] tags / json 「编辑 JSON」按钮；顺序 = descriptor 顺序 + 锁定在末尾', () => {
    expect(rowOf(html, 'mode')).toContain('ant-select');
    expect(rowOf(html, 'timeoutMs')).toContain('ant-input-number');
    expect(rowOf(html, 'endpoint')).toContain('value="http://x:1"');
    expect(rowOf(html, 'tags')).toContain('ant-select-multiple');
    expect(rowOf(html, 'policy')).toContain('编辑 JSON');
    expect(keysOf(html)).toEqual(['enabled', 'endpoint', 'apiKey', 'token', 'mode', 'timeoutMs', 'tags', 'policy', 'fromFile', 'provider', 'fileSwitch', 'protocol']);
  });
  it('tier 过滤 / only / exclude / 隐藏字段（o5-adapter 的工具开关不渲染）', () => {
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" />))).toEqual(['enabled', 'endpoint', 'apiKey', 'token', 'mode', 'fromFile', 'provider']);
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" tier="advanced" />))).toEqual(['timeoutMs', 'tags', 'policy', 'fileSwitch', 'protocol']);
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" tier="advanced" showLocked={false} />))).toEqual(['timeoutMs', 'tags', 'policy', 'fileSwitch']);
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" only={['mode', 'protocol']} />))).toEqual(['mode', 'protocol']);
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" tier="all" exclude={['enabled', 'endpoint']} />))).not.toContain('enabled');
    const o5 = render(<CompactNamespaceRows namespace="o5-adapter" tier="all" />);
    expect(keysOf(o5)).toEqual(['backendWsUrl', 'backendToken', 'dialect', 'checkpointProfileId', 'nonSpokenScheduling']);
    expect(o5).not.toContain('delegateTaskEnabled');
    expect(o5).not.toContain('showCardEnabled');
  });
  it('锁定项：只读文本 + 锁图标（aria-label = 锁定原因）；配置文件来源：只读 + 「配置文件」标签 + 文件提示；文件来源的开关禁用', () => {
    const locked = rowOf(html, 'protocol');
    expect(locked).toContain('cpm-cfg-readonly');
    expect(locked).toContain('>v3<');
    expect(locked).toContain('anticon-lock');
    expect(locked).toContain('aria-label="协议契约锁定"');
    expect(locked).toContain('cpm-cfg-row-readonly');
    expect(locked).not.toContain('<input');
    const fromFile = rowOf(html, 'fromFile');
    expect(fromFile).toContain('cpm-cfg-source-file');
    expect(fromFile).toContain('>file-value<');
    expect(fromFile).toContain('配置文件');
    expect(fromFile).toContain('/etc/cpm/config.json');
    expect(fromFile).toContain('配置文件优先于设置页');
    const fileSwitch = rowOf(html, 'fileSwitch');
    expect(fileSwitch).toContain('ant-switch-disabled');
    expect(fileSwitch).toContain('anticon-lock');
  });
  it('secret：未设置 placeholder=「未设置」且没有「清除」；已设置 placeholder=masked + 「清除」在名称旁；输入框恒从空开始', () => {
    const unset = rowOf(html, 'apiKey');
    expect(unset).toContain('placeholder="未设置"');
    expect(unset).toContain('ant-input-password');
    expect(unset).not.toContain('清除');
    const set = rowOf(html, 'token');
    expect(set).toContain('placeholder="sk-***abc"');
    expect(set).toContain('清除');
    expect(set.indexOf('清除')).toBeLessThan(set.indexOf('ant-input-password'));
    expect(set).not.toContain('value="sk-***abc"');
  });
  it('visibleWhen 不满足不渲染，满足渲染；filter 过滤与空结果文案', () => {
    expect(html).not.toContain('data-key="externalUrl"');
    client.setQueryData(['config', 'demo-ext'], { ...DEMO, namespace: 'demo-ext', fields: DEMO.fields.map((candidate) => (candidate.key === 'provider' ? { ...candidate, value: 'external' } : candidate)) });
    expect(render(<CompactNamespaceRows namespace="demo-ext" />)).toContain('data-key="externalUrl"');
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" tier="all" filter="endpoint" />))).toEqual(['endpoint']);
    expect(keysOf(render(<CompactNamespaceRows namespace="demo" tier="all" filter="毫秒" />))).toEqual(['timeoutMs']);
    const empty = render(<CompactNamespaceRows namespace="demo" tier="all" filter="zzz" />);
    expect(empty).toContain('没有匹配的设置项');
    expect(empty).not.toContain('data-key=');
  });
  it('index 入口导出的是同一个组件 / 同一个 store；dense 加类名；配置没到渲染加载态', () => {
    expect(CompactFromIndex).toBe(CompactNamespaceRows);
    expect(RowFromIndex).toBe(SettingRow);
    expect(HelpFromIndex).toBe(useSettingsHelp);
    expect(render(<CompactNamespaceRows namespace="demo" dense />)).toContain('cpm-row-dense');
    expect(render(<CompactNamespaceRows namespace="never-loaded" />)).toContain('cpm-cfg-rows-loading');
  });
});

describe('AdvancedSettingsLink / AdvancedSettingsBody', () => {
  it('给了 count 直接渲染「高级设置（N）」；count=0 不渲染；label 覆盖；自算 count 与弹窗口径一致', () => {
    const given = render(<AdvancedSettingsLink namespace="brain" count={21} />);
    expect(given).toContain('高级设置（21）');
    expect(given).toContain('data-namespace="brain"');
    expect(given).toContain('data-tier="advanced"');
    expect(render(<AdvancedSettingsLink namespace="brain" count={0} />)).toBe('');
    expect(render(<AdvancedSettingsLink namespace="demo" tier="all" label="配置" />)).toContain('配置');
    // demo：高级 3 + 文件开关 1 + 锁定 1 = 5
    expect(render(<AdvancedSettingsLink namespace="demo" />)).toContain('data-count="5"');
    expect(render(<AdvancedSettingsLink namespace="o5-adapter" tier="all" exclude={['backendWsUrl', 'backendToken']} />)).toContain('高级设置（3）');
    expect(render(<AdvancedSettingsLink namespace="never-loaded" />)).toBe('');
  });
  it('弹窗标题：局部视图带「· 高级设置」，整面视图就是配置面名', () => {
    expect(advancedModalTitle('任务模型', { tier: 'advanced' }, '高级设置')).toBe('任务模型 · 高级设置');
    expect(advancedModalTitle('任务模型', { tier: 'all', exclude: ['endpoint'] }, '高级设置')).toBe('任务模型 · 高级设置');
    expect(advancedModalTitle('语音转写', { tier: 'all' }, '高级设置')).toBe('语音转写');
    expect(advancedModalTitle('语音转写', { tier: 'all', exclude: [] }, '高级设置')).toBe('语音转写');
  });
  it('弹窗主体：左栏 标题 + 搜索框 + 只有高级档行 + checkable 的「测试连接」｜右栏侧边解释面板（没悬停时显示配置面说明）；没有底部说明条', () => {
    const body = render(<AdvancedSettingsBody target={{ namespace: 'demo', tier: 'advanced' }} />);
    expect(body).toContain('演示配置面 · 高级设置');
    expect(body).toContain('placeholder="搜索设置项（名称 / 说明 / 键名）"');
    expect(keysOf(body)).toEqual(['timeoutMs', 'tags', 'policy', 'fileSwitch', 'protocol']);
    expect(body).toContain('测试连接');
    expect(body).not.toContain('cpm-cfg-advanced-help');
    // 两栏：左栏（头部 / 主体 / 脚部）在前，侧边面板在后且在左栏之外
    const mainAt = body.indexOf('cpm-cfg-advanced-main');
    const footAt = body.indexOf('cpm-cfg-advanced-foot');
    const sideAt = body.indexOf('cpm-settings-help cpm-cfg-advanced-side');
    expect(mainAt).toBeGreaterThan(-1);
    expect(footAt).toBeGreaterThan(mainAt);
    expect(sideAt).toBeGreaterThan(footAt);
    const side = body.slice(sideAt);
    expect(side).toContain('data-mode="fallback"');
    expect(side).toContain('演示配置面');
    expect(side).toContain('这是一句配置面说明');
    // 左栏不放说明
    expect(body.slice(0, sideAt)).not.toContain('这是一句配置面说明');
    const all = render(<AdvancedSettingsBody target={{ namespace: 'o5-adapter', tier: 'all', exclude: ['backendWsUrl', 'backendToken'] }} />);
    expect(all).toContain('前台语音模型 · 高级设置');
    expect(keysOf(all)).toEqual(['dialect', 'checkpointProfileId', 'nonSpokenScheduling']);
    expect(all).not.toContain('测试连接');
  });
  it('侧边解释面板：有悬停条目时显示条目（标题 + 正文 + meta）；主弹窗的分组兜底不串进二级弹窗', () => {
    seedStore(useSettingsHelp, { entry: { title: '超时', text: '毫秒数', meta: [{ label: '键', value: 'demo.timeoutMs' }] }, fallback: { title: '对话', text: '主弹窗分组描述' } });
    const body = render(<AdvancedSettingsBody target={{ namespace: 'demo', tier: 'advanced' }} />);
    const side = body.slice(body.indexOf('cpm-cfg-advanced-side'));
    expect(side).toContain('data-mode="entry"');
    expect(side).toContain('>超时<');
    expect(side).toContain('毫秒数');
    expect(side).toContain('<dt>键</dt><dd title="demo.timeoutMs">demo.timeoutMs</dd>');
    seedStore(useSettingsHelp, { entry: null, fallback: { title: '对话', text: '主弹窗分组描述' } });
    const idle = render(<AdvancedSettingsBody target={{ namespace: 'demo', tier: 'advanced' }} />);
    expect(idle).not.toContain('主弹窗分组描述');
    expect(idle.slice(idle.indexOf('cpm-cfg-advanced-side'))).toContain('这是一句配置面说明');
  });
});

describe('六语', () => {
  for (const locale of LOCALES) {
    it(`${locale}：紧凑行与弹窗主体都渲染，无 undefined；解释面板 meta 文案齐全`, () => {
      const rows = render(<CompactNamespaceRows namespace="demo" tier="all" />, locale);
      const body = render(<AdvancedSettingsBody target={{ namespace: 'demo', tier: 'advanced' }} />, locale);
      const link = render(<AdvancedSettingsLink namespace="demo" count={3} />, locale);
      for (const html of [rows, body, link]) {
        expect(html.replace(/undefined_list/g, '')).not.toContain('undefined');
      }
      const t = getMessages(locale).settings.compact;
      expect(link).toContain(t.advanced(3));
      expect(rows).toContain(`placeholder="${t.unset}"`);
      expect(body).toContain(t.advancedTitle);
      for (const text of [t.meta.key, t.meta.defaultValue, t.meta.source, t.meta.tier, t.source.file, t.source.db, t.source.default, t.tier.common, t.tier.advanced, t.tier.locked]) {
        expect(text.trim() !== '', locale).toBe(true);
      }
    });
  }
});
