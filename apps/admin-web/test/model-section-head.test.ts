/**
 * 设置 › 模型与端点（IA 1015 · 08-01）：
 * - 分区标题行：「前台语音模型」等标题不让位给按钮——标题 flex 不收缩，标题行可折行，按钮组靠右、放不下时整组折到下一行；
 *   标题只在比整行还宽时才省略（max-width: 100%）；
 * - 「更多模型能力」四行按用途命名：六语都是「用途（术语）」——用途在前、术语留在括号里（开发者要术语，名字要一眼看懂）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '../src/i18n/locale';
import { getMessages } from '../src/i18n/messages';

const CSS = fs.readFileSync(path.resolve(__dirname, '../src/components/settings/models/models.css'), 'utf8');

/** 取某个选择器（精确匹配整段 prelude）的声明块。 */
function rule(selector: string): string {
  const re = new RegExp(`(^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const match = re.exec(CSS);
  if (match === null) throw new Error(`没有规则 ${selector}`);
  return match[2] ?? '';
}

describe('分区标题行不截断标题', () => {
  it('标题不收缩；标题行可折行；按钮组靠右、自己也可折行', () => {
    expect(rule('.cpm-model-section-title')).toMatch(/flex:\s*0 0 auto/);
    expect(rule('.cpm-model-section-title')).toMatch(/max-width:\s*100%/);
    expect(rule('.cpm-model-section-title')).not.toMatch(/flex:\s*1 1 auto/);
    expect(rule('.cpm-model-section-head')).toMatch(/flex-wrap:\s*wrap/);
    const actions = rule('.cpm-model-section-actions');
    expect(actions).toMatch(/margin-left:\s*auto/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).not.toMatch(/flex:\s*none/);
  });
});

describe('更多模型能力四行按用途命名', () => {
  const TERMS = { asr: 'ASR', embedding: 'Embedding' } as const;
  for (const locale of LOCALES) {
    it(`${locale}：用途在前、术语在括号里；ASR / Embedding 术语保留`, () => {
      const more = getMessages(locale).settings.modelsPanel.more;
      const titles = { asr: more.asr.title, embedding: more.embedding.title, router: more.router.title, agents: more.agents.title };
      for (const [key, title] of Object.entries(titles)) {
        // 「用途（术语）」/「Purpose (term)」：括号前是用途，括号里是术语
        expect(title, `${locale}.${key}`).toMatch(/^[^（(]+\s?[（(][^）)]+[）)]$/);
      }
      expect(titles.asr).toContain(TERMS.asr);
      expect(titles.embedding).toContain(TERMS.embedding);
      // 用途不是术语本身：括号前不以 ASR / Embedding 开头
      expect(titles.asr.startsWith(TERMS.asr)).toBe(false);
      expect(titles.embedding.startsWith(TERMS.embedding)).toBe(false);
    });
  }
});
