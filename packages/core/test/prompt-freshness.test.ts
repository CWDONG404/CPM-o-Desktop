/**
 * 过期提示词规则（@cpmo/protocol prompt-freshness.ts，体检与 v28 迁移同源）对当前默认值的守卫：
 * - 当前五个默认提示词（含 English 两段）本身一律不命中（不然体检会误报、迁移会白换）；
 * - 当前默认值的指纹不在「历史默认」清单里；
 * - 改了默认提示词这条会失败：把被换掉的那版指纹加进 HISTORICAL_DEFAULT_FINGERPRINTS，再把这里的指纹更新成新默认的——
 *   这样存着旧默认原文的库照样会被体检认出来、下次启动被默认提示词收敛（services/prompt-defaults.ts）换新。
 */
import { describe, expect, it } from 'vitest';
import { HISTORICAL_DEFAULT_FINGERPRINTS, PROMPT_FRESHNESS_FIELDS, promptFingerprint, stalePromptReasons } from '@cpmo/protocol';
import { DEFAULT_BRAIN_SYSTEM_PROMPT } from '../src/plugins/brain/prompts';
import { DEFAULT_DELEGATION_CONTRACT, DEFAULT_TASK_PROMPT } from '../src/plugins/interaction-bridge/prompts';
import { DEFAULT_DELEGATION_CONTRACT_EN, DEFAULT_TASK_PROMPT_EN } from '../src/plugins/interaction-bridge/prompts-en';
import { brainConfigSpec } from '../src/plugins/brain';
import { interactionConfigSpec } from '../src/plugins/interaction-bridge';

const CURRENT: Record<string, string> = {
  'brain.systemPrompt': DEFAULT_BRAIN_SYSTEM_PROMPT,
  'interaction.taskPrompt': DEFAULT_TASK_PROMPT,
  'interaction.delegationContract': DEFAULT_DELEGATION_CONTRACT,
  'interaction.taskPromptEn': DEFAULT_TASK_PROMPT_EN,
  'interaction.delegationContractEn': DEFAULT_DELEGATION_CONTRACT_EN,
};

/** 当前默认值的指纹（改默认提示词时：旧指纹挪进 HISTORICAL_DEFAULT_FINGERPRINTS，这里换成新的）。 */
const CURRENT_FINGERPRINTS: Record<string, string> = {
  'brain.systemPrompt': '1797:0a8716d91ff89c',
  'interaction.taskPrompt': '285:16e9147cdd6833',
  'interaction.delegationContract': '351:1beb59861e6930',
  'interaction.taskPromptEn': '996:0d4c2ce11b5837',
  'interaction.delegationContractEn': '1144:183465050c7972',
};

describe('过期提示词规则 · 当前默认值守卫', () => {
  it('配置面的默认值就是 prompts.ts 里这几段（迁移换新的目标与设置页「恢复默认」一致）', () => {
    expect(brainConfigSpec.defaults.systemPrompt).toBe(DEFAULT_BRAIN_SYSTEM_PROMPT);
    expect(interactionConfigSpec.defaults.taskPrompt).toBe(DEFAULT_TASK_PROMPT);
    expect(interactionConfigSpec.defaults.delegationContract).toBe(DEFAULT_DELEGATION_CONTRACT);
    expect(interactionConfigSpec.defaults.taskPromptEn).toBe(DEFAULT_TASK_PROMPT_EN);
    expect(interactionConfigSpec.defaults.delegationContractEn).toBe(DEFAULT_DELEGATION_CONTRACT_EN);
    expect(PROMPT_FRESHNESS_FIELDS.map((field) => `${field.namespace}.${field.key}`)).toEqual(Object.keys(CURRENT));
  });

  it('当前默认值一律不命中过期规则（按字段比、不按字段比都一样）', () => {
    for (const [field, text] of Object.entries(CURRENT)) {
      expect(stalePromptReasons(text, new Set(), field), field).toEqual([]);
      expect(stalePromptReasons(text, new Set()), field).toEqual([]);
    }
  });

  it('当前默认值的指纹没变、也不在历史默认清单里（改了默认提示词请按文件头说明更新两处）', () => {
    for (const [field, text] of Object.entries(CURRENT)) {
      const fingerprint = promptFingerprint(text);
      expect(fingerprint, `${field} 的默认值改了：把旧指纹 ${CURRENT_FINGERPRINTS[field]} 加进 HISTORICAL_DEFAULT_FINGERPRINTS，再把这里换成 ${fingerprint}`).toBe(
        CURRENT_FINGERPRINTS[field],
      );
      for (const list of Object.values(HISTORICAL_DEFAULT_FINGERPRINTS)) expect(list).not.toContain(fingerprint);
    }
  });

  it('指纹按空白归一：换行压成空格、首尾空白不影响；改一个字就不同', () => {
    const text = DEFAULT_TASK_PROMPT;
    expect(promptFingerprint(text.replace(/\n+/g, ' '))).toBe(promptFingerprint(text));
    expect(promptFingerprint(`  ${text}\n`)).toBe(promptFingerprint(text));
    expect(promptFingerprint(text.replace('简单搜索', '直接搜索'))).not.toBe(promptFingerprint(text));
  });
});
