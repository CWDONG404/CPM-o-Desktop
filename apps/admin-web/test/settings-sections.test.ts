/**
 * 设置弹窗分组模型单测（纯函数，不 import React 组件）：
 * - 11 组顺序与 key 固定（12-04：桌宠之后新增「浏览器伴读」组，认领 reading-companion（原能力页抽屉的页内家），分组本身进搜索——用例在本文件末尾；
 *   10-18：模型组之后新增「音色」组，不认领 namespace，接管 o5-adapter.voice 的深链——用例在本文件末尾；第三轮：外观 / 桌宠拆成两组；快速开始→模型顶部清单、高级 catchAll→诊断 › 开发者选项、观测页→独立路由；
 *   10-14：对话之后新增「系统提示词」组，不认领 namespace，接管提示词字段的深链——用例在 settings-prompts-group.test.ts；
 *   10-16：取消「任务与工具」组，brain-router → 模型、executor / speakerLock → 权限与安全、fork / wire-ledger → 开发者，页内家 namespace 哪组都不出）；
 * - buildSettingsSections：认领顺序、registry 里没有的跳过、catchAll 只收未认领的（页内家不收）、HIDDEN_NAMESPACES 任何组都不出、文案随语言；
 * - resolveSettingsTarget：page > ns > g；别名 setup / pet / language / advanced / brain / connect / media / memory / tasks / api；旧写法 ?ns=about；
 * - fieldPlacementOf：pane / advanced 两种结果与 undefined（模型组五个面一律 advanced，外观面一律 pane，权限的高风险工具前缀 advanced）；advancedTierOf；
 * - 深链解析 parseSettingsQuery / diagnosticsRouteOf / diagnosticsPath。
 */
import { afterAll, describe, expect, it } from 'vitest';
import {
  ADVANCED_ONLY_FIELDS,
  ADVANCED_ONLY_NAMESPACES,
  DIAG_PAGES,
  DIAG_PAGE_KEYS,
  GROUP_ALIASES,
  HIDDEN_NAMESPACES,
  ONBOARDING_RESTART_PATH,
  OWN_FORM_NAMESPACES,
  PAGE_HOMED_NAMESPACES,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_KEYS,
  advancedTierOf,
  buildSettingsSections,
  diagnosticsPath,
  diagnosticsRouteOf,
  fieldAnchorOf,
  fieldPlacementOf,
  isAdvancedOnlyField,
  isDiagPageKey,
  namespaceShortLabel,
  parseSettingsQuery,
  resolveSettingsTarget,
  sectionOfNamespace,
  settingsSectionHref,
  type FieldLike,
  type RegistryEntryLike,
} from '../src/components/settings/settingsSections';
import { PAGE_SETTINGS_HOMES } from '../src/components/settings/pageHomes';
import { fieldHomeOf, homedFieldsOf } from '../src/components/settings/fieldHomes';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { en } from '../src/i18n/messages/en';
import { zhCN } from '../src/i18n/messages/zh-CN';

import { useFakeSessionPush } from './helpers/fakeSessionPush';

// 数据与隐私组里「推送」那一项的命名空间由推送目标提供（ext/session-push）：这里换上假目标（demo-push），
// 于是断言对「装了目标」与「没装目标」两种发行都是同一套口径，不必写死本发行自带那一个。
const restorePush = useFakeSessionPush();
afterAll(restorePush);


/** docs/config-reference.md 的 namespace（评测桥 / 评测服务两面不在这里，用例单独补）+ 一个未被任何组认领的假面。 */
const NAMESPACES = [
  'agent-runner',
  'appearance',
  'asr',
  'brain',
  'brain-router',
  'brain-tools',
  'canvas',
  'demo-push',
  'developer',
  'executor',
  'fork',
  'interaction',
  'mcp',
  'memory',
  'metrics',
  'o5-adapter',
  'otel',
  'perception',
  'permission',
  'pet',
  'recording',
  'rotation',
  'rule-gate',
  'search',
  'speakerLock',
  'tool-registry',
  'reading-companion',
  'tools',
  'foreground-memory',
  'foreground-archive',
  'wire-ledger',
  'experimental-x',
];
const registry: RegistryEntryLike[] = NAMESPACES.map((namespace) => ({ namespace, label: `${namespace} 标签`, description: `${namespace} 说明` }));

const text = zhCN.settings;
const sections = buildSettingsSections(registry, text);
const byKey = (key: string) => sections.find((section) => section.key === key)!;
/** 页内家（功能页「设置」抽屉）的 namespace：记忆 / 自动化 / 能力 / 画布页（浏览器伴读 12-04 起归设置自己的分组）。 */
const PAGE_HOMED = ['memory', 'foreground-memory', 'perception', 'rule-gate', 'brain-tools', 'agent-runner', 'tool-registry', 'canvas'];

describe('SETTINGS_SECTIONS / buildSettingsSections', () => {
  it('固定 11 组，顺序 models → voice → conversation → prompts → permission → data → appearance → pet → browser → diagnostics → about（任务与工具组已取消）；注册表为空时 11 组仍在', () => {
    expect(SETTINGS_SECTION_KEYS).toEqual(['models', 'voice', 'conversation', 'prompts', 'permission', 'data', 'appearance', 'pet', 'browser', 'diagnostics', 'about']);
    expect(SETTINGS_SECTION_KEYS).not.toContain('tasks');
    expect(SETTINGS_SECTIONS.map((def) => def.key)).toEqual([...SETTINGS_SECTION_KEYS]);
    expect(sections.map((section) => section.key)).toEqual([...SETTINGS_SECTION_KEYS]);
    expect(buildSettingsSections([], text).map((section) => [section.key, section.available])).toEqual(SETTINGS_SECTION_KEYS.map((key) => [key, []]));
    // 全表只有诊断一个 catchAll
    expect(SETTINGS_SECTIONS.filter((def) => def.catchAll === true).map((def) => def.key)).toEqual(['diagnostics']);
  });

  it('各组去向（10-16）：brain-router 并入模型组；对话只留会话接入 + 会话切换；权限与安全 = 权限档位 + 命令执行 + 声纹锁；数据与隐私只留存档 / 录音 / 推送；开发者显式认领 fork / wire 台账，MCP 走兜底', () => {
    expect(byKey('models').available).toEqual(['o5-adapter', 'brain', 'asr', 'search', 'brain-router']);
    // rotation（会话切换与记忆）归对话组；perception 去了自动化页，speakerLock 去了权限与安全
    expect(byKey('conversation').available).toEqual(['interaction', 'rotation']);
    // 系统提示词组 / 音色组不认领 namespace（字段级接管，见 promptFields / fieldHomes）；o5-adapter 仍归模型组
    expect(byKey('prompts').available).toEqual([]);
    expect(byKey('voice').available).toEqual([]);
    expect(byKey('permission').available).toEqual(['permission', 'executor', 'speakerLock']);
    expect(byKey('data').available).toEqual(['foreground-archive', 'recording', 'demo-push']);
    expect(byKey('appearance').available).toEqual(['appearance']);
    expect(byKey('pet').available).toEqual(['pet']);
    expect(byKey('browser').available).toEqual(['reading-companion']);
    // 显式认领的在前（评测桥 / 评测服务不在这份注册表里，自动跳过），未被任何组认领的（mcp / experimental-x）按注册表顺序追加
    expect(byKey('diagnostics').available).toEqual(['developer', 'otel', 'metrics', 'fork', 'wire-ledger', 'tools', 'mcp', 'experimental-x']);
    expect(SETTINGS_SECTIONS.find((def) => def.key === 'diagnostics')!.namespaces).toEqual(['developer', 'otel', 'metrics', 'fork', 'wire-ledger', 'tools', 'evalBridge', 'evalServe']);
    expect(byKey('diagnostics').pages).toEqual(['topology', 'monitoring', 'interaction', 'trace', 'sessions', 'executor', 'bus', 'api-docs']);
    expect(byKey('about').available).toEqual([]);
    // 不是页内家的注册表 namespace 恰好归一个组；页内家一个组都不归
    const owners = new Map<string, string[]>();
    for (const section of sections) for (const namespace of section.available) owners.set(namespace, [...(owners.get(namespace) ?? []), section.key]);
    for (const namespace of NAMESPACES) expect(owners.get(namespace) ?? [], namespace).toHaveLength(PAGE_HOMED.includes(namespace) ? 0 : 1);
  });

  it('页内家 namespace 视为已认领：任何分组都不出、兜底（开发者）也不收；不当页内家时兜底照收', () => {
    expect([...PAGE_HOMED_NAMESPACES].sort()).toEqual(Object.keys(PAGE_SETTINGS_HOMES).sort());
    expect([...PAGE_HOMED_NAMESPACES].sort()).toEqual([...PAGE_HOMED].sort());
    for (const def of SETTINGS_SECTIONS) for (const namespace of PAGE_HOMED) expect(def.namespaces, `${def.key} 显式认领了 ${namespace}`).not.toContain(namespace);
    for (const section of sections) for (const namespace of PAGE_HOMED) expect(section.available, `${section.key} 出了 ${namespace}`).not.toContain(namespace);
    // 第五个参数 = 页内家清单：传空数组时它们没人认领，全落进 catchAll——证明是「页内家」口径把它们挡在兜底外面的
    const unhomed = buildSettingsSections(registry, text, SETTINGS_SECTIONS, [], []);
    expect(unhomed.find((section) => section.key === 'diagnostics')!.available).toEqual(expect.arrayContaining(PAGE_HOMED));
  });

  it('注册表里没有的 namespace 自动跳过；HIDDEN_NAMESPACES 任何组都不出（兜底也不收留）', () => {
    const partial = buildSettingsSections(registry.filter((entry) => !['speakerLock', 'fork', 'experimental-x', 'pet'].includes(entry.namespace)), text);
    expect(partial.find((section) => section.key === 'conversation')!.available).toEqual(['interaction', 'rotation']);
    expect(partial.find((section) => section.key === 'permission')!.available).toEqual(['permission', 'executor']);
    expect(partial.find((section) => section.key === 'pet')!.available).toEqual([]);
    expect(partial.find((section) => section.key === 'diagnostics')!.available).not.toContain('experimental-x');
    expect(partial.find((section) => section.key === 'diagnostics')!.available).not.toContain('fork');
    expect(HIDDEN_NAMESPACES).toEqual([]);
    const hidden = buildSettingsSections(registry, text, SETTINGS_SECTIONS, ['otel', 'asr', 'experimental-x']);
    expect(hidden.find((section) => section.key === 'diagnostics')!.available).toEqual(['developer', 'metrics', 'fork', 'wire-ledger', 'tools', 'mcp']);
    expect(hidden.find((section) => section.key === 'models')!.available).toEqual(['o5-adapter', 'brain', 'search', 'brain-router']);
    // 评测桥 / 评测服务在注册表里时进开发者选项（显式认领，排在兜底前面）
    const withEval = buildSettingsSections([...registry, { namespace: 'evalServe' }, { namespace: 'evalBridge' }], text);
    expect(withEval.find((section) => section.key === 'diagnostics')!.available).toEqual(['developer', 'otel', 'metrics', 'fork', 'wire-ledger', 'tools', 'evalBridge', 'evalServe', 'mcp', 'experimental-x']);
  });

  it('分组标签与一句描述来自文案包，随语言变；key 不变', () => {
    expect(sections.map((section) => section.label)).toEqual(['模型与端点', '音色', '对话', '系统提示词', '权限与安全', '数据与隐私', '外观', '桌宠', '浏览器伴读', '开发者', '关于与更新']);
    for (const section of sections) expect(section.description, section.key).not.toBe('');
    const english = buildSettingsSections(registry, en.settings);
    expect(english.map((section) => section.key)).toEqual(sections.map((section) => section.key));
    expect(english.map((section) => section.label)).toEqual(['Models & endpoints', 'Voice', 'Conversation', 'System prompts', 'Permissions & security', 'Data & privacy', 'Appearance', 'Desktop pet', 'Browser reading companion', 'Developer', 'About & updates']);
    for (const locale of LOCALES) expect(Object.keys(getMessages(locale).settings.sections), locale).not.toContain('tasks');
    expect(english.find((section) => section.key === 'about')!.description).toBe(en.settings.sections.about.description);
    expect(english.map((section) => section.available)).toEqual(sections.map((section) => section.available));
  });
});

describe('namespace 短名', () => {
  it('wire 台账有人话短名「通信记录（wire 台账）」，六语都保留术语 wire；会话接入不再带「与提示词」', () => {
    expect(namespaceShortLabel(zhCN.settings, 'wire-ledger')).toBe('通信记录（wire 台账）');
    expect(namespaceShortLabel(zhCN.settings, 'interaction')).toBe('会话接入');
    for (const locale of LOCALES) expect(namespaceShortLabel(getMessages(locale).settings, 'wire-ledger'), locale).toMatch(/wire/);
    // 没列短名的回落注册表 label
    expect(namespaceShortLabel(zhCN.settings, 'fork')).toBeUndefined();
  });
});

describe('观测页', () => {
  it('8 个 page key 各有文案键；diagnosticsPath 带 / 不带问号的 search 都行；isDiagPageKey 只认这 8 个；引导重跑路径固定', () => {
    expect(DIAG_PAGE_KEYS).toEqual(['topology', 'monitoring', 'interaction', 'trace', 'sessions', 'executor', 'bus', 'api-docs']);
    for (const page of DIAG_PAGE_KEYS) expect(text.diagPages[DIAG_PAGES[page].text].label, page).not.toBe('');
    expect(diagnosticsPath('bus')).toBe('/diagnostics/bus');
    expect(diagnosticsPath('topology', '?node=brain')).toBe('/diagnostics/topology?node=brain');
    expect(diagnosticsPath('topology', 'node=brain')).toBe('/diagnostics/topology?node=brain');
    expect(isDiagPageKey('bus')).toBe(true);
    expect(isDiagPageKey('about')).toBe(false);
    expect(isDiagPageKey(undefined)).toBe(false);
    expect(isDiagPageKey('toString')).toBe(false);
    expect(ONBOARDING_RESTART_PATH).toBe('/onboarding?restart=1');
  });
});

describe('parseSettingsQuery / diagnosticsRouteOf', () => {
  it('三种写法同义；?g= 与 ?group= 同义；其它参数进 extra；空值不进', () => {
    expect(parseSettingsQuery('?ns=brain&field=maxRounds')).toEqual({ ns: 'brain', field: 'maxRounds' });
    expect(parseSettingsQuery('ns=brain&field=maxRounds')).toEqual({ ns: 'brain', field: 'maxRounds' });
    expect(parseSettingsQuery('/settings?g=about&update=1')).toEqual({ group: 'about', extra: { update: '1' } });
    expect(parseSettingsQuery('?group=about&update=1')).toEqual({ group: 'about', extra: { update: '1' } });
    expect(parseSettingsQuery('?page=topology&node=brain')).toEqual({ page: 'topology', extra: { node: 'brain' } });
    expect(parseSettingsQuery('?ns=&g=')).toEqual({});
    expect(parseSettingsQuery('')).toEqual({});
  });

  it('?page=<观测页> → /diagnostics/<page>（其它参数原样带过去）；别名 ?g=api → 接口文档页；不是观测页 → null', () => {
    expect(diagnosticsRouteOf(parseSettingsQuery('?page=bus'))).toBe('/diagnostics/bus');
    expect(diagnosticsRouteOf(parseSettingsQuery('?page=topology&node=brain'))).toBe('/diagnostics/topology?node=brain');
    expect(diagnosticsRouteOf(parseSettingsQuery('?g=api'))).toBe('/diagnostics/api-docs');
    expect(diagnosticsRouteOf(parseSettingsQuery('?page=nope&ns=brain'))).toBeNull();
    expect(diagnosticsRouteOf(parseSettingsQuery('?ns=o5-adapter&field=backendWsUrl'))).toBeNull();
    expect(diagnosticsRouteOf({})).toBeNull();
  });
});

describe('resolveSettingsTarget', () => {
  const resolve = (search: string) => resolveSettingsTarget(parseSettingsQuery(search), sections)!;

  it('?g= / ?group=：分组 key 直达；旧分组名经别名映射（setup→models+清单锚点、pet→pet、language→appearance+语言锚点、advanced→diagnostics+开发者选项、brain / connect / tasks→models、media→conversation、memory→data）', () => {
    for (const key of SETTINGS_SECTION_KEYS) expect(resolve(`?g=${key}`).section.key).toBe(key);
    expect(resolve('?group=about').section.key).toBe('about');
    expect(resolve('?g=setup')).toMatchObject({ section: { key: 'models' }, anchor: 'checklist' });
    expect(resolve('?g=pet')).toEqual({ section: byKey('pet') });
    expect(resolve('?g=language')).toMatchObject({ section: { key: 'appearance' }, anchor: 'language' });
    expect(resolve('?g=advanced')).toMatchObject({ section: { key: 'diagnostics' }, anchor: 'developer' });
    expect(resolve('?g=brain').section.key).toBe('models');
    expect(resolve('?g=connect').section.key).toBe('models');
    expect(resolve('?g=media').section.key).toBe('conversation');
    expect(resolve('?g=memory').section.key).toBe('data');
    // 「任务与工具」组取消（10-16）：旧书签 ?g=tasks 落模型组
    expect(resolve('?g=tasks')).toEqual({ section: byKey('models') });
    expect(GROUP_ALIASES.tasks).toEqual({ section: 'models' });
    // 会话切换线的旧分组名 session → 对话组
    expect(resolve('?g=session').section.key).toBe('conversation');
    // ?g=api 是观测页：解析结果带 page（路由层据此跳 /diagnostics/api-docs，不开弹窗）
    expect(resolve('?g=api')).toMatchObject({ section: { key: 'diagnostics' }, page: 'api-docs' });
    expect(GROUP_ALIASES.api).toEqual({ section: 'diagnostics', page: 'api-docs' });
    expect(GROUP_ALIASES.pet).toEqual({ section: 'pet' });
  });

  it('?ns=：落认领该面的分组并带 namespace / field；模型组五个面不按字段分流', () => {
    expect(resolve('?ns=interaction')).toMatchObject({ section: { key: 'conversation' }, namespace: 'interaction' });
    expect(resolve('?ns=rotation&field=strategy')).toMatchObject({ section: { key: 'conversation' }, namespace: 'rotation', field: 'strategy' });
    expect(resolve('?ns=executor&field=allowPrefixes')).toMatchObject({ section: { key: 'permission' }, namespace: 'executor', field: 'allowPrefixes' });
    expect(resolve('?ns=speakerLock&field=mode')).toMatchObject({ section: { key: 'permission' }, namespace: 'speakerLock', field: 'mode' });
    expect(resolve('?ns=brain-router')).toMatchObject({ section: { key: 'models' }, namespace: 'brain-router' });
    expect(resolve('?ns=fork')).toMatchObject({ section: { key: 'diagnostics' }, namespace: 'fork' });
    expect(resolve('?ns=wire-ledger')).toMatchObject({ section: { key: 'diagnostics' }, namespace: 'wire-ledger' });
    // 页内家不归任何分组：弹窗壳先一步关弹窗跳功能页（pageHomeTarget）；这里只落别名 / 回落分组，不带 namespace
    expect(resolve('?ns=memory')).toEqual({ section: byKey('data') });
    expect(resolve('?ns=perception&field=kwsEnabled')).toEqual({ section: byKey('models') });
    expect(resolve('?ns=otel')).toMatchObject({ section: { key: 'diagnostics' }, namespace: 'otel' });
    expect(resolve('?ns=experimental-x')).toMatchObject({ section: { key: 'diagnostics' }, namespace: 'experimental-x' });
    expect(resolve('?ns=pet&field=pinMode')).toMatchObject({ section: { key: 'pet' }, namespace: 'pet', field: 'pinMode' });
    expect(resolve('?ns=appearance&field=palette')).toMatchObject({ section: { key: 'appearance' }, namespace: 'appearance', field: 'palette' });
    expect(resolve('?ns=o5-adapter&field=backendWsUrl')).toMatchObject({ section: { key: 'models' }, namespace: 'o5-adapter', field: 'backendWsUrl' });
    expect(resolve('?ns=o5-adapter&field=dialect')).toMatchObject({ section: { key: 'models' }, namespace: 'o5-adapter', field: 'dialect' });
    expect(resolve('?ns=brain')).toMatchObject({ section: { key: 'models' }, namespace: 'brain' });
    expect(resolve('?ns=brain&field=endpoint')).toMatchObject({ section: { key: 'models' }, namespace: 'brain', field: 'endpoint' });
    expect(resolve('?ns=brain&field=maxRounds')).toMatchObject({ section: { key: 'models' }, namespace: 'brain', field: 'maxRounds' });
    expect(sectionOfNamespace(sections, 'brain')!.key).toBe('models');
    expect(sectionOfNamespace(sections, 'pet')!.key).toBe('pet');
    expect(sectionOfNamespace(sections, 'nope')).toBeUndefined();
  });

  it('旧写法 ?ns=<分组名 / 别名>（about / permission / appearance / pet / language / models / setup）仍落对应分组', () => {
    expect(resolve('?ns=about').section.key).toBe('about');
    expect(resolve('?ns=permission')).toMatchObject({ section: { key: 'permission' }, namespace: 'permission' });
    expect(resolve('?ns=appearance')).toMatchObject({ section: { key: 'appearance' }, namespace: 'appearance' });
    expect(resolve('?ns=language')).toMatchObject({ section: { key: 'appearance' }, anchor: 'language' });
    expect(resolve('?ns=models').section.key).toBe('models');
    expect(resolve('?ns=setup')).toMatchObject({ section: { key: 'models' }, anchor: 'checklist' });
    // 注册表里没有 pet 时 ?ns=pet 走别名仍落桌宠组（组还在，只是没有配置面）
    const withoutPet = buildSettingsSections(registry.filter((entry) => entry.namespace !== 'pet'), text);
    expect(resolveSettingsTarget({ ns: 'pet' }, withoutPet)).toMatchObject({ section: { key: 'pet' } });
    expect(resolveSettingsTarget({ ns: 'pet' }, withoutPet)).not.toHaveProperty('namespace');
  });

  it('优先级 page > ns > g；都不认识回落 models；sections 为空 undefined；interaction 的 page 与 ns 不混淆', () => {
    expect(resolve('?page=monitoring&ns=brain&g=about')).toMatchObject({ section: { key: 'diagnostics' }, page: 'monitoring' });
    expect(resolve('?ns=brain&g=about')).toMatchObject({ section: { key: 'models' }, namespace: 'brain' });
    expect(resolve('?page=nope&ns=brain')).toMatchObject({ section: { key: 'models' }, namespace: 'brain' });
    expect(resolve('?page=nope&ns=nope&g=data').section.key).toBe('data');
    expect(resolve('?page=nope&ns=nope&g=nope')).toEqual({ section: byKey('models') });
    expect(resolve('')).toEqual({ section: byKey('models') });
    expect(resolveSettingsTarget({ ns: 'brain' }, [])).toBeUndefined();
    expect(resolve('?page=interaction')).toMatchObject({ section: { key: 'diagnostics' }, page: 'interaction' });
    expect(resolve('?ns=interaction')).toMatchObject({ section: { key: 'conversation' }, namespace: 'interaction' });
    expect(resolve('?page=executor').page).toBe('executor');
    expect(resolve('?ns=executor').section.key).toBe('permission');
    expect(settingsSectionHref('diagnostics')).toBe('/settings?g=diagnostics');
    expect(settingsSectionHref('pet')).toBe('/settings?g=pet');
  });
});

describe('fieldPlacementOf / advancedTierOf（深链字段落点）', () => {
  const fieldOf = (key: string, tier: FieldLike['uiHint']['tier'] = 'common'): FieldLike => ({ key, uiHint: { tier } });
  const brain = { fields: [fieldOf('endpoint'), fieldOf('model'), fieldOf('apiKey'), fieldOf('systemPrompt'), fieldOf('maxRounds', 'advanced'), fieldOf('frozen', 'locked')] };
  const voice = { fields: [fieldOf('backendWsUrl'), fieldOf('backendToken'), fieldOf('dialect'), fieldOf('checkpointProfileId', 'advanced')] };
  const executor = { fields: [fieldOf('allowlist'), fieldOf('timeoutMs', 'advanced')] };
  const pet = { fields: [fieldOf('pinMode'), fieldOf('scale', 'advanced')] };
  const appearance = { fields: [fieldOf('theme'), fieldOf('transparency', 'advanced')] };

  it('模型组五个面（o5-adapter / brain / asr / search / brain-router）的任何字段 → advanced（整面 tier=all）；brain.systemPrompt 例外（归系统提示词组 → pane）', () => {
    expect(ADVANCED_ONLY_NAMESPACES).toEqual(['o5-adapter', 'brain', 'asr', 'search', 'brain-router']);
    expect(fieldPlacementOf({ fields: [fieldOf('model')] }, 'brain-router', 'model')).toBe('advanced');
    expect(advancedTierOf('brain-router', 'common')).toBe('all');
    for (const key of ['endpoint', 'apiKey', 'maxRounds', 'frozen']) expect(fieldPlacementOf(brain, 'brain', key), key).toBe('advanced');
    expect(fieldPlacementOf(brain, 'brain', 'systemPrompt')).toBe('pane');
    for (const key of ['backendWsUrl', 'dialect', 'checkpointProfileId']) expect(fieldPlacementOf(voice, 'o5-adapter', key), key).toBe('advanced');
    expect(fieldPlacementOf({ fields: [fieldOf('enabled')] }, 'asr', 'enabled')).toBe('advanced');
    expect(advancedTierOf('brain', 'common')).toBe('all');
    expect(advancedTierOf('brain', 'advanced')).toBe('all');
    expect(advancedTierOf('o5-adapter', 'locked')).toBe('all');
  });

  it('普通面：常用档 → pane、高级档 → advanced（二级弹窗只看高级档）；外观面一律 pane；桌宠面按档位；没 descriptor / 没 field / 字段不存在 → undefined', () => {
    expect(fieldPlacementOf(executor, 'executor', 'allowlist')).toBe('pane');
    expect(fieldPlacementOf(executor, 'executor', 'timeoutMs')).toBe('advanced');
    expect(advancedTierOf('executor', 'common')).toBe('all');
    expect(advancedTierOf('executor', 'advanced')).toBe('advanced');
    expect(advancedTierOf('executor', 'locked')).toBe('advanced');
    expect(OWN_FORM_NAMESPACES).toEqual(['appearance']);
    expect(fieldPlacementOf(appearance, 'appearance', 'theme')).toBe('pane');
    expect(fieldPlacementOf(appearance, 'appearance', 'transparency')).toBe('pane');
    expect(fieldPlacementOf(pet, 'pet', 'pinMode')).toBe('pane');
    expect(fieldPlacementOf(pet, 'pet', 'scale')).toBe('advanced');
    expect(fieldPlacementOf(undefined, 'executor', 'allowlist')).toBeUndefined();
    expect(fieldPlacementOf(executor, 'executor', undefined)).toBeUndefined();
    expect(fieldPlacementOf(executor, 'executor', '')).toBeUndefined();
    expect(fieldPlacementOf(executor, 'executor', 'nope')).toBeUndefined();
  });

  it('权限档位的高风险工具前缀（常用档）只在二级弹窗出：深链落 advanced、二级弹窗看整面；其它常用字段照旧 pane', () => {
    const permission = { fields: [fieldOf('tier'), fieldOf('riskyToolPrefixes'), fieldOf('authorizeTimeoutMs', 'advanced')] };
    expect(ADVANCED_ONLY_FIELDS).toEqual({ permission: ['riskyToolPrefixes'] });
    expect(isAdvancedOnlyField('permission', 'riskyToolPrefixes')).toBe(true);
    expect(isAdvancedOnlyField('permission', 'tier')).toBe(false);
    expect(isAdvancedOnlyField('executor', 'riskyToolPrefixes')).toBe(false);
    expect(fieldPlacementOf(permission, 'permission', 'riskyToolPrefixes')).toBe('advanced');
    expect(advancedTierOf('permission', 'common')).toBe('all');
    expect(fieldPlacementOf(permission, 'permission', 'tier')).toBe('pane');
    expect(fieldPlacementOf(permission, 'permission', 'authorizeTimeoutMs')).toBe('advanced');
  });
});

describe('「音色」分组（10-18：从「模型与端点」挪出来单独成组）', () => {
  const resolve = (search: string) => resolveSettingsTarget(parseSettingsQuery(search), sections)!;
  const voiceDescriptor = { fields: [{ key: 'backendWsUrl', uiHint: { tier: 'common' as const } }, { key: 'voice', uiHint: { tier: 'common' as const } }] };

  it('字段深链 ?ns=o5-adapter&field=voice（服务端 errorField / 体检 action / 搜索都发它）→ 音色分组、voices 区块、pane 落点', () => {
    expect(resolve('?ns=o5-adapter&field=voice')).toEqual({ section: byKey('voice'), namespace: 'o5-adapter', field: 'voice', anchor: 'voices' });
    expect(fieldPlacementOf(voiceDescriptor, 'o5-adapter', 'voice')).toBe('pane');
    expect(fieldAnchorOf('o5-adapter', 'voice')).toBe('voices');
    expect(fieldHomeOf('o5-adapter', 'voice')).toEqual({ section: 'voice', anchor: 'voices' });
    // 同一面的其它字段照旧落模型组的二级弹窗
    expect(resolve('?ns=o5-adapter&field=backendWsUrl').section.key).toBe('models');
    expect(fieldPlacementOf(voiceDescriptor, 'o5-adapter', 'backendWsUrl')).toBe('advanced');
    expect(fieldHomeOf('o5-adapter', undefined)).toBeUndefined();
    expect(fieldHomeOf('brain', 'voice')).toBeUndefined();
    expect(homedFieldsOf('o5-adapter')).toEqual(['voice']);
    expect(homedFieldsOf('brain')).toEqual([]);
  });

  it('?g=voice 直达；别名 voices / timbre / voice-library 落音色分组的 voices 区块；旧写法 ?ns=voice 也认', () => {
    expect(resolve('?g=voice')).toEqual({ section: byKey('voice') });
    for (const alias of ['voices', 'timbre', 'voice-library']) {
      expect(resolve(`?g=${alias}`), alias).toEqual({ section: byKey('voice'), anchor: 'voices' });
      expect(GROUP_ALIASES[alias], alias).toEqual({ section: 'voice', anchor: 'voices' });
    }
    expect(resolve('?ns=voice').section.key).toBe('voice');
    expect(settingsSectionHref('voice')).toBe('/settings?g=voice');
  });

  it('旧落点（10-16~10-18 音色区块在模型组时唯一的入口就是字段深链）不落空：注册表里没有这个字段的老核心也落音色分组', () => {
    expect(resolve('?ns=o5-adapter&field=voice').section.key).toBe('voice');
    // 注册表里 o5-adapter 都没有：音色分组照样在（不认领 namespace），字段深链照样落它
    const bare = buildSettingsSections([], text);
    expect(resolveSettingsTarget({ ns: 'o5-adapter', field: 'voice' }, bare)).toMatchObject({ section: { key: 'voice' }, anchor: 'voices' });
    // 没有字段的老核心：落点算不出（undefined），弹窗只落分组，不开二级弹窗
    expect(fieldPlacementOf({ fields: [{ key: 'backendWsUrl', uiHint: { tier: 'common' } }] }, 'o5-adapter', 'voice')).toBeUndefined();
  });
});

describe('「浏览器伴读」分组（12-04：用户「没看到伴读插件在哪设置」——此前只在能力页前台工具 page_read 那一行下面）', () => {
  const resolve = (search: string) => resolveSettingsTarget(parseSettingsQuery(search), sections)!;
  const descriptor = {
    fields: [
      { key: 'enabled', uiHint: { tier: 'common' as const } },
      { key: 'port', uiHint: { tier: 'advanced' as const } },
      { key: 'token', uiHint: { tier: 'advanced' as const } },
    ],
  };

  it('桌宠之后、开发者之前；认领 reading-companion 整面（不再是能力页抽屉的页内家），分组本身进搜索', () => {
    const keys = [...SETTINGS_SECTION_KEYS];
    expect(keys.indexOf('browser')).toBe(keys.indexOf('pet') + 1);
    expect(keys.indexOf('browser')).toBe(keys.indexOf('diagnostics') - 1);
    const def = SETTINGS_SECTIONS.find((candidate) => candidate.key === 'browser')!;
    expect(def.namespaces).toEqual(['reading-companion']);
    expect(def.searchEntry).toBe(true);
    expect(SETTINGS_SECTIONS.filter((candidate) => candidate.searchEntry === true).map((candidate) => candidate.key)).toEqual(['browser']);
    expect(PAGE_HOMED_NAMESPACES).not.toContain('reading-companion');
    expect(byKey('browser').label).toBe('浏览器伴读');
    expect(byKey('browser').description).toContain('启用浏览器伴读');
    // 注册表里没有伴读面（旧服务端 / 插件没装上）：分组照样在，只是认领不到配置面
    expect(buildSettingsSections([], text).find((section) => section.key === 'browser')!.available).toEqual([]);
  });

  it('?g=browser 直达；别名 reading-companion / reading / companion；?ns=reading-companion 落本组；规范深链 /settings?g=browser', () => {
    expect(resolve('?g=browser')).toEqual({ section: byKey('browser') });
    for (const alias of ['reading-companion', 'reading', 'companion']) expect(resolve(`?g=${alias}`).section.key, alias).toBe('browser');
    expect(resolve('?ns=reading-companion')).toEqual({ section: byKey('browser'), namespace: 'reading-companion' });
    expect(settingsSectionHref('browser')).toBe('/settings?g=browser');
  });

  it('字段深链：enabled（常用档）→ 分组里高亮「启用浏览器伴读」那一行；端口 / 令牌（高级档）→ 二级「高级设置」弹窗', () => {
    expect(resolve('?ns=reading-companion&field=enabled')).toEqual({ section: byKey('browser'), namespace: 'reading-companion', field: 'enabled' });
    expect(fieldPlacementOf(descriptor, 'reading-companion', 'enabled')).toBe('pane');
    expect(fieldPlacementOf(descriptor, 'reading-companion', 'port')).toBe('advanced');
    expect(advancedTierOf('reading-companion', 'advanced')).toBe('advanced');
  });

  it('六语都有分组名、描述与搜索关键词（keywords 含「reading」「chrome」，非中日语言不串中日文字）', () => {
    for (const locale of LOCALES) {
      const entry = getMessages(locale).settings.sections.browser as { label: string; description: string; keywords?: string };
      expect(entry.label.trim(), locale).not.toBe('');
      expect(entry.description.trim(), locale).not.toBe('');
      expect(entry.keywords?.toLowerCase(), locale).toContain('reading');
      expect(entry.keywords?.toLowerCase(), locale).toContain('chrome');
    }
  });
});
