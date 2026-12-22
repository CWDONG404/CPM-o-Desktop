/**
 * 唤醒词拼音行生成单测（perception/pinyin.ts）。
 */
import { describe, expect, it } from 'vitest';
import { kwsKeywordLine, kwsKeywordLines } from '../src/plugins/perception/pinyin';

describe('kwsKeywordLine', () => {
  it('中文词 → 声母+带调韵母 token 行，@ 标签为原词', () => {
    const line = kwsKeywordLine('小助手');
    expect(line.endsWith('@小助手')).toBe(true);
    const tokens = line.split('@')[0]?.trim().split(/\s+/) ?? [];
    // 三字词：每字 声母+韵母 = 6 token
    expect(tokens).toHaveLength(6);
    expect(tokens[0]).toBe('x');
  });

  it('零声母字只输出韵母；纯符号词抛错', () => {
    const line = kwsKeywordLine('爱');
    expect(line.split('@')[0]?.trim().split(/\s+/)).toHaveLength(1);
    expect(() => kwsKeywordLine('!!!')).toThrow();
  });
});

describe('kwsKeywordLines', () => {
  it('生成本体 + 「在吗」+ 短词叠词变体，标签统一回报原词；无法转拼音的词进 skipped', () => {
    const { lines, skipped } = kwsKeywordLines(['小助手', '###']);
    expect(skipped).toEqual(['###']);
    // 本体 / 小助手在吗 / 小助手小助手（≤3 字叠词）
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(line.endsWith('@小助手')).toBe(true);
    }
  });

  it('去重：重复词只生成一次', () => {
    const { lines } = kwsKeywordLines(['管家', '管家']);
    const bodies = lines.filter((line) => line.endsWith('@管家'));
    expect(new Set(bodies).size).toBe(bodies.length);
  });
});
