import { describe, expect, it } from 'vitest';
import { taskLanguage } from '../src/plugins/coding-agent';
import { englishSummaryWords, runInstructions, spokenConclusion } from '../src/plugins/coding-agent/spoken-summary';

const base = { agentLabel: 'Codex', cwd: '/repo', workspaceName: 'demo', isolation: 'direct' as const, summaryMaxChars: 80 };

describe('coding agent 口播总结的语言', () => {
  it('缺省中文；en 换成英文说明，口播标记不变、词数上限折半', () => {
    expect(runInstructions(base)).toContain('中文口语总结');
    const en = runInstructions({ ...base, language: 'en' });
    expect(en).toContain('【口播摘要】one spoken English sentence of at most 40 words');
    expect(en).toContain('workspace "demo"');
    expect(en.replace('【口播摘要】', '')).not.toMatch(/\p{Script=Han}/u);
    expect(englishSummaryWords(20)).toBe(15);
  });

  it('界面语言优先，其次会话 locale（en* → en）', () => {
    expect(taskLanguage({ language: 'en', runtimeContext: { locale: 'zh-CN' } })).toBe('en');
    expect(taskLanguage({ runtimeContext: { locale: 'en-US' } })).toBe('en');
    expect(taskLanguage({ runtimeContext: { locale: 'zh-CN' } })).toBe('zh-CN');
    expect(taskLanguage({})).toBe('zh-CN');
  });

  it('英文摘要不按中文字数截断；没摘要时的兜底句是英文', () => {
    const sentence = 'I added an install section to the README covering pnpm install and the dev server, and nothing else needs doing on your side.';
    expect(spokenConclusion(`done\n\n【口播摘要】${sentence}`, 'Codex', 80, 'en').spoken).toBe(sentence);
    expect(spokenConclusion(`done\n\n【口播摘要】${sentence}`, 'Codex', 80).spoken.length).toBeLessThanOrEqual(80);
    expect(spokenConclusion('', 'Codex', 80, 'en').spoken).toBe('Codex is done; details are on screen.');
  });
});
