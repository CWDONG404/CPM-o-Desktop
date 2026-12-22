/**
 * 设置 › 系统提示词组（10-14）的结构与深链（纯函数）：
 * - 分组 prompts 在对话之后、不认领 namespace；别名 ?g=prompt / system-prompt / prompt-preview（预览块锚点）/ prompt-language；
 * - 提示词字段深链（?ns=interaction&field=taskPrompt|delegationContract|taskPromptEn|delegationContractEn|customPromptLanguages、
 *   ?ns=brain&field=systemPrompt）落 prompts 组、pane 高亮（不论档位、不论 brain 是模型组的面）；其它字段照旧；
 * - rowHiddenFieldsOf：这些字段不在对话组 / 模型组的紧凑行、二级弹窗与计数里（能力页字段照旧隐藏）；
 * - 全局搜索：提示词字段的分组名记成系统提示词组，落点 pane；
 * - 就绪清单 / 「提示词可能已过期」的回落深链落 prompts 组；builtinBaseOfField；
 * - 图标与六语文案齐全。
 */
import { describe, expect, it } from 'vitest';
import { hiddenFieldsOf } from '../src/components/settings/capabilityHomes';
import { compactRowsOf, offCardCount } from '../src/components/settings/compact/compactModel';
import { SETTINGS_SECTION_ICONS } from '../src/components/settings/modal/settingsIcons';
import { PROMPT_FIELDS, builtinBaseOfField, isPromptField, promptFieldsOf, rowHiddenFieldsOf } from '../src/components/settings/promptFields';
import { buildSearchIndex, searchSettings } from '../src/components/settings/search/searchModel';
import { GROUP_ALIASES, SETTINGS_SECTIONS, buildSettingsSections, fieldPlacementOf, parseSettingsQuery, resolveSettingsTarget } from '../src/components/settings/settingsSections';
import { PROMPT_FRESHNESS_ADVISORY } from '../src/components/setup/setupModel';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';
import { zhCN } from '../src/i18n/messages/zh-CN';
import { advancedFieldCount } from '../src/store/advancedSettings';
import type { ConfigFieldDescriptor, ConfigNamespaceDescriptor } from '../src/types/api';

const field = (key: string, label: string, tier: ConfigFieldDescriptor['uiHint']['tier'] = 'common', kind: ConfigFieldDescriptor['kind'] = 'string'): ConfigFieldDescriptor =>
  ({ key, kind, defaultValue: kind === 'json' ? [] : '', value: kind === 'json' ? [] : '', uiHint: { label, tier } }) as ConfigFieldDescriptor;

const INTERACTION: ConfigNamespaceDescriptor = {
  namespace: 'interaction',
  label: '会话接入',
  version: 1,
  fields: [
    field('voicePromptMode', '后台提问口播'),
    field('taskPrompt', '语音模型任务提示词'),
    field('delegationContract', '委派纪律', 'advanced'),
    field('taskPromptEn', '语音模型任务提示词（English）'),
    field('delegationContractEn', '委派纪律（English）', 'advanced'),
    field('customPromptLanguages', '自定义提示词语种', 'advanced', 'json'),
    field('backfillSpeakDirective', '回填口播指令', 'advanced'),
  ],
};
const BRAIN: ConfigNamespaceDescriptor = {
  namespace: 'brain',
  label: '任务模型',
  version: 1,
  fields: [
    field('endpoint', '模型端点'),
    field('systemPrompt', '系统提示词'),
    field('orchestrationProtocol', '编排协议', 'advanced'),
    field('orchestrationProtocolNoSubtasks', '编排协议（无子任务）', 'advanced'),
    field('delegationProtocol', '前台委派协议', 'advanced'),
    field('subtaskSystemPrompt', '子任务系统提示词', 'advanced'),
    field('maxRounds', '最大轮数', 'advanced'),
  ],
};
const REGISTRY = [INTERACTION, BRAIN, { namespace: 'o5-adapter', label: '语音模型', version: 1, fields: [field('backendWsUrl', '端点'), field('searchEnabled', '搜索', 'common', 'boolean')] }] as ConfigNamespaceDescriptor[];
const sections = buildSettingsSections(REGISTRY, zhCN.settings);
const resolve = (search: string) => resolveSettingsTarget(parseSettingsQuery(search), sections)!;

describe('分组与别名', () => {
  it('prompts 在对话之后、不认领 namespace（interaction 仍归对话、brain 仍归模型组）', () => {
    const keys = SETTINGS_SECTIONS.map((def) => def.key);
    expect(keys.indexOf('prompts')).toBe(keys.indexOf('conversation') + 1);
    expect(SETTINGS_SECTIONS.find((def) => def.key === 'prompts')!.namespaces).toEqual([]);
    expect(sections.find((section) => section.key === 'prompts')).toMatchObject({ label: '系统提示词', available: [] });
    expect(sections.find((section) => section.key === 'conversation')!.available).toContain('interaction');
    expect(sections.find((section) => section.key === 'models')!.available).toContain('brain');
  });

  it('?g=prompts 直达；旧写法 / 别名 prompt、system-prompt → 分组；prompt-preview → 预览块锚点；prompt-language → 语种块', () => {
    expect(resolve('?g=prompts')).toEqual({ section: sections.find((section) => section.key === 'prompts') });
    expect(resolve('?g=prompt').section.key).toBe('prompts');
    expect(resolve('?g=system-prompt').section.key).toBe('prompts');
    expect(resolve('?g=prompt-preview')).toMatchObject({ section: { key: 'prompts' }, anchor: 'prompt' });
    expect(resolve('?g=prompt-language')).toMatchObject({ section: { key: 'prompts' }, anchor: 'prompt-language' });
    expect(resolve('?ns=prompt').section.key).toBe('prompts');
    expect(GROUP_ALIASES['prompt-preview']).toEqual({ section: 'prompts', anchor: 'prompt' });
  });
});

describe('字段深链落点', () => {
  it('interaction 的提示词字段与 brain.systemPrompt → prompts 组 + namespace / field；placement 一律 pane（含高级档 / 模型组的面）', () => {
    for (const key of PROMPT_FIELDS.interaction!) {
      expect(resolve(`?ns=interaction&field=${key}`), key).toEqual({ section: sections.find((section) => section.key === 'prompts'), namespace: 'interaction', field: key });
      // fixture 里有的键 → pane；没有的（老服务端）→ undefined（测试只验证 isPromptField 逻辑走 pane，不要求 fixture 全覆盖）
      const placement = fieldPlacementOf(INTERACTION, 'interaction', key);
      if (placement !== undefined) {
        expect(placement, key).toBe('pane');
      }
    }
    expect(resolve('?ns=brain&field=systemPrompt')).toMatchObject({ section: { key: 'prompts' }, namespace: 'brain', field: 'systemPrompt' });
    expect(fieldPlacementOf(BRAIN, 'brain', 'systemPrompt')).toBe('pane');
    // 就绪清单「提示词可能已过期」回落深链
    expect(resolve(PROMPT_FRESHNESS_ADVISORY.fallbackHref)).toMatchObject({ section: { key: 'prompts' }, field: 'systemPrompt' });
  });

  it('其它字段与不带 field 的 ?ns= 照旧：interaction → 对话组；brain → 模型组（二级弹窗）；配置面没有该字段（老服务端）→ 只落分组', () => {
    expect(resolve('?ns=interaction')).toMatchObject({ section: { key: 'conversation' }, namespace: 'interaction' });
    expect(resolve('?ns=interaction&field=voicePromptMode')).toMatchObject({ section: { key: 'conversation' }, field: 'voicePromptMode' });
    expect(resolve('?ns=brain')).toMatchObject({ section: { key: 'models' } });
    expect(resolve('?ns=brain&field=maxRounds')).toMatchObject({ section: { key: 'models' } });
    expect(fieldPlacementOf(BRAIN, 'brain', 'maxRounds')).toBe('advanced');
    // backfillSpeakDirective 现在归系统提示词分组，placement = pane
    expect(fieldPlacementOf(INTERACTION, 'interaction', 'backfillSpeakDirective')).toBe('pane');
    expect(fieldPlacementOf({ fields: [] }, 'interaction', 'taskPromptEn')).toBeUndefined();
  });

  it('isPromptField / promptFieldsOf / builtinBaseOfField', () => {
    expect(isPromptField('interaction', 'taskPromptEn')).toBe(true);
    expect(isPromptField('interaction', 'voicePromptMode')).toBe(false);
    expect(isPromptField('brain', 'systemPrompt')).toBe(true);
    expect(isPromptField('brain', undefined)).toBe(false);
    expect(isPromptField(null, 'systemPrompt')).toBe(false);
    expect(promptFieldsOf('perception')).toEqual([]);
    expect(builtinBaseOfField('interaction', 'taskPrompt')).toBe('zh-CN');
    expect(builtinBaseOfField('interaction', 'delegationContract')).toBe('zh-CN');
    expect(builtinBaseOfField('interaction', 'taskPromptEn')).toBe('en');
    expect(builtinBaseOfField('interaction', 'delegationContractEn')).toBe('en');
    expect(builtinBaseOfField('interaction', 'customPromptLanguages')).toBeUndefined();
    expect(builtinBaseOfField('brain', 'systemPrompt')).toBeUndefined();
  });
});

describe('其它分组不再显示提示词字段（避免两处可改）', () => {
  it('rowHiddenFieldsOf = 能力页字段 + 提示词字段 + 专属分组字段（o5-adapter.voice → 音色分组）', () => {
    expect(rowHiddenFieldsOf('interaction')).toEqual([...PROMPT_FIELDS.interaction!]);
    // brain 现在有五个提示词键：systemPrompt + 四个协议键
    expect(rowHiddenFieldsOf('brain')).toEqual([...PROMPT_FIELDS.brain!]);
    expect(rowHiddenFieldsOf('o5-adapter')).toEqual([...hiddenFieldsOf('o5-adapter'), 'voice']);
    expect(rowHiddenFieldsOf('perception')).toEqual([]);
  });

  it('对话组紧凑行 / 高级设置计数 / 模型组卡片外计数都扣掉提示词字段', () => {
    const rows = (descriptor: ConfigNamespaceDescriptor, tier: 'common' | 'all') => compactRowsOf(descriptor, { tier, hidden: rowHiddenFieldsOf(descriptor.namespace) }).map((row) => row.field.key);
    expect(rows(INTERACTION, 'common')).toEqual(['voicePromptMode']);
    // backfillSpeakDirective 现在归系统提示词分组，从对话组的紧凑行移走
    expect(rows(INTERACTION, 'all')).toEqual(['voicePromptMode']);
    expect(advancedFieldCount(INTERACTION)).toBe(0);
    // brain 里只剩 endpoint / maxRounds（其余五个归提示词分组）
    expect(rows(BRAIN, 'all')).toEqual(['endpoint', 'maxRounds']);
    expect(offCardCount(BRAIN, ['endpoint'])).toBe(1);
  });
});

describe('全局搜索', () => {
  it('提示词字段：分组名 = 系统提示词、落点 pane、深链不变；其它字段照旧', () => {
    const index = buildSearchIndex(REGISTRY, sections, zhCN.settings);
    const byId = (id: string) => index.find((item) => `${item.namespace}.${item.key}` === id)!;
    for (const id of ['interaction.taskPrompt', 'interaction.delegationContractEn', 'interaction.customPromptLanguages', 'brain.systemPrompt']) {
      expect(byId(id), id).toMatchObject({ sectionKey: 'prompts', sectionLabel: '系统提示词', where: 'pane' });
    }
    expect(byId('brain.systemPrompt').href).toBe('/settings?ns=brain&field=systemPrompt');
    expect(byId('interaction.voicePromptMode')).toMatchObject({ sectionKey: 'conversation', where: 'pane' });
    expect(byId('brain.maxRounds')).toMatchObject({ sectionKey: 'models', where: 'advanced' });
    // 搜分组名「系统提示词」也能找到这些字段
    expect(searchSettings(index, '系统提示词').items.map((item) => `${item.namespace}.${item.key}`)).toEqual(expect.arrayContaining(['interaction.taskPromptEn', 'brain.systemPrompt']));
  });
});

describe('图标与文案', () => {
  it('prompts 有图标；六语有分组标签 / 描述、面板与弹窗文案；三种 tag 错误各一句；体检字段名表含英文两键', () => {
    expect(SETTINGS_SECTION_ICONS.prompts).toBeDefined();
    for (const locale of LOCALES) {
      const m = getMessages(locale);
      expect(m.settings.sections.prompts.label, locale).not.toBe('');
      expect(m.settings.sections.prompts.description, locale).not.toBe('');
      expect(m.settings.prompts.voiceTitle('X'), locale).toContain('X');
      expect(m.settings.prompts.inherited('English'), locale).toContain('English');
      expect(m.settings.promptPreview.language('English', 'en-US'), locale).toContain('en-US');
      expect(m.settings.promptPreview.toolDescriptions(3), locale).toContain('3');
      const issues = m.settings.prompts.dialog.issues;
      expect(new Set([issues.format, issues.builtin, issues.duplicate]).size, locale).toBe(3);
      expect(m.setup.promptFreshness.fields.interaction.taskPromptEn, locale).not.toBe('');
      expect(m.setup.promptFreshness.fields.interaction.delegationContractEn, locale).not.toBe('');
    }
  });
});
