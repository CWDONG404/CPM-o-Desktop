/**
 * 「提示词可能已过期」（就绪体检 prompt-freshness）的界面：
 * - 就绪清单：体检报了且带明细时在末尾追加提醒行（标题 / 说明 / 按钮走文案包，说明按明细逐字段拼当前语言的原因），
 *   没问题时不出现；
 * - 设置页字段旁：StalePromptNotice（原因同上；值来自配置文件时没有「恢复默认」按钮、改说去配置文件里改）；
 *   ConfigForm 的 fieldNotices 挂在对应字段的输入框上方；右栏体检行有问题时标题换成「提示词可能已过期」；
 * - 六语文案齐全，en 无中文残留。
 */
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { ConfigForm } from '../src/components/ConfigForm';
import { itemLabel } from '../src/components/settings/PrecheckPanel';
import { StalePromptNotice } from '../src/components/setup/StalePromptNotice';
import { SETUP_ESSENTIALS, deriveSetupSummary, describeStalePrompts, stalePromptFindings } from '../src/components/setup/setupModel';
import { getMessages } from '../src/i18n/messages';
import { LOCALES, useLocaleStore } from '../src/i18n/locale';
import { seedStore } from './helpers/ssrStore';
import type { ConfigNamespaceDescriptor, HealthPrecheckItem, StalePromptFinding } from '../src/types/api';

const CJK = /[぀-ヿ一-鿿]/;

const FINDINGS: StalePromptFinding[] = [
  {
    namespace: 'brain',
    key: 'systemPrompt',
    label: '任务模型系统提示词',
    reasons: [{ kind: 'runtime-context' }, { kind: 'retired-tool', tools: ['serp_search'] }, { kind: 'legacy-rule', rules: ['cron-for-time'] }],
  },
  { namespace: 'interaction', key: 'delegationContract', label: '委派纪律', reasons: [{ kind: 'legacy-rule', rules: ['delegate-all-facts'] }], fromFile: true },
];

const staleItem: HealthPrecheckItem = {
  key: 'prompt-freshness',
  label: '提示词可能已过期',
  status: 'warn',
  detail: '服务端原文',
  action: { label: '去恢复默认', href: '/settings?ns=brain&field=systemPrompt' },
  prompts: FINDINGS,
};
const okBase: HealthPrecheckItem[] = SETUP_ESSENTIALS.map((essential) => ({ key: essential.key, label: essential.key, status: 'ok', detail: 'ok' }));

beforeEach(() => {
  seedStore(useLocaleStore, { preference: 'zh-CN', locale: 'zh-CN' });
});

describe('就绪清单的提醒行', () => {
  it('体检报了且带明细：末尾追加「提示词可能已过期」，说明逐字段列原因，落点用体检给的入口，算进待处理', () => {
    const m = getMessages('zh-CN');
    const summary = deriveSetupSummary([...okBase, staleItem], m.setup);
    const row = summary.rows.at(-1)!;
    expect(row).toMatchObject({
      key: 'prompt-freshness',
      title: '提示词可能已过期',
      state: 'warn',
      required: false,
      href: '/settings?ns=brain&field=systemPrompt',
      actionLabel: '去恢复默认',
    });
    expect(row.detail).toBe(
      '任务模型系统提示词：写死了某次会话的运行时上下文（session_id / current_time_iso 等），引用了已下线的工具 serp_search，' +
        '沿用了旧版说法「取当前时间用 cron_schedule」（现在当前时间在会话运行时上下文里，不用建定时任务）；' +
        '委派纪律：沿用了旧版委派纪律「客观事实一律委派后台」（现在简单搜索、计算、轻量卡片优先用前台工具）（由配置文件提供，需在配置文件里改）',
    );
    expect(summary.total).toBe(SETUP_ESSENTIALS.length + 1);
    expect(summary.readyToStart).toBe(true);
    expect(summary.attention.map((item) => item.key)).toEqual(['prompt-freshness']);
  });

  it('没问题（ok）或旧服务端没给明细：不出提醒行', () => {
    const m = getMessages('zh-CN');
    const ok = deriveSetupSummary([...okBase, { ...staleItem, status: 'ok', prompts: undefined }], m.setup);
    expect(ok.rows.map((row) => row.key)).not.toContain('prompt-freshness');
    expect(ok.total).toBe(SETUP_ESSENTIALS.length);
    expect(stalePromptFindings([{ ...staleItem, prompts: undefined }])).toEqual([]);
  });

  it('换语言：说明按当前语言拼，en 无中文残留；六语都有标题 / 说明 / 原因文案', () => {
    const en = getMessages('en');
    const row = deriveSetupSummary([...okBase, staleItem], en.setup).rows.at(-1)!;
    expect(row.title).toBe('Prompts may be outdated');
    expect(row.detail).not.toMatch(CJK);
    expect(row.detail).toContain('Task model system prompt: ');
    for (const locale of LOCALES) {
      const t = getMessages(locale).setup;
      expect(t.essentials.promptFreshness.title, locale).not.toBe('');
      expect(describeStalePrompts(FINDINGS, t.promptFreshness), locale).not.toBe('');
      if (locale !== 'zh-CN') expect(t.promptFreshness.legacyRules['delegate-all-facts'], locale).not.toBe(getMessages('zh-CN').setup.promptFreshness.legacyRules['delegate-all-facts']);
    }
  });

  it('右栏体检行：有问题时标题是「提示词可能已过期」，没问题时是「已存提示词」', () => {
    const m = getMessages('zh-CN');
    expect(itemLabel(m, staleItem)).toBe('提示词可能已过期');
    expect(itemLabel(m, { ...staleItem, status: 'ok' })).toBe('已存提示词');
  });
});

describe('设置页字段旁的提醒', () => {
  it('StalePromptNotice：写明原因并给「恢复默认」（确认后才写）；值来自配置文件时只说去配置文件里改', () => {
    const html = renderToStaticMarkup(<StalePromptNotice finding={FINDINGS[0]!} restoring={false} onRestore={() => undefined} />);
    expect(html).toContain('这段提示词可能已过期：写死了某次会话的运行时上下文');
    expect(html).toContain('serp_search');
    expect(html).toContain('恢复默认');
    const fromFile = renderToStaticMarkup(<StalePromptNotice finding={FINDINGS[1]!} restoring={false} onRestore={() => undefined} />);
    expect(fromFile).toContain('值由配置文件提供');
    expect(fromFile).not.toContain('<button');
  });

  it('ConfigForm.fieldNotices：提醒挂在对应字段的输入框上方，其它字段不受影响', () => {
    const descriptor = {
      namespace: 'brain',
      label: '任务模型',
      version: 3,
      checkable: false,
      fields: [
        { key: 'systemPrompt', kind: 'string', value: '旧提示词', defaultValue: '新默认', uiHint: { label: '系统提示词', tier: 'common' } },
        { key: 'model', kind: 'string', value: 'qwen', defaultValue: 'qwen', uiHint: { label: '模型', tier: 'common' } },
      ],
    } as unknown as ConfigNamespaceDescriptor;
    const html = renderToStaticMarkup(
      <ConfigForm descriptor={descriptor} saving={false} onSave={() => undefined} fieldNotices={{ systemPrompt: <span className="probe-notice">提醒</span> }} />,
    );
    const field = html.slice(html.indexOf('data-config-field="systemPrompt"'), html.indexOf('data-config-field="model"'));
    expect(field).toContain('probe-notice');
    expect(field.indexOf('probe-notice')).toBeLessThan(field.indexOf('<textarea') >= 0 ? field.indexOf('<textarea') : field.indexOf('<input'));
    expect(html.slice(html.indexOf('data-config-field="model"'))).not.toContain('probe-notice');
  });
});
