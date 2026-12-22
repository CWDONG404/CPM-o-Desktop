/**
 * 功能参数的页内家（pageHomes.ts）：地址拼装、URL 参数读写、每个页内家 namespace 都在某个功能页的抽屉列表里。
 */
import { describe, expect, it } from 'vitest';
import {
  FEATURE_SETTINGS_NAMESPACES,
  PAGE_SETTINGS_HOMES,
  featureSettingsHref,
  isPageHomedNamespace,
  pageSettingsHref,
  readSettingsParams,
  withoutSettingsParams,
} from '../src/components/settings/pageHomes';

describe('pageHomes', () => {
  it('页内家 namespace 与功能页抽屉列表一一对应', () => {
    const listed = Object.values(FEATURE_SETTINGS_NAMESPACES).flat();
    expect([...listed].sort()).toEqual(Object.keys(PAGE_SETTINGS_HOMES).sort());
    for (const [namespace, home] of Object.entries(PAGE_SETTINGS_HOMES)) {
      expect(FEATURE_SETTINGS_NAMESPACES[home.feature]).toContain(namespace);
    }
  });

  it('pageSettingsHref：带 tab 的页带 ?tab=，字段可选', () => {
    expect(pageSettingsHref('memory', 'l1TokenBudget')).toBe('/memory?settings=memory&settingsField=l1TokenBudget');
    expect(pageSettingsHref('perception')).toBe('/automation?tab=perception&settings=perception');
    expect(pageSettingsHref('brain-tools', 'serperApiKey')).toBe('/capabilities?tab=background&settings=brain-tools&settingsField=serperApiKey');
    // 浏览器伴读 12-04 起归设置 › 浏览器伴读（不再是能力页抽屉的页内家）：端口 / 令牌 / 翻页等待在该分组的「高级设置」
    expect(pageSettingsHref('reading-companion', 'port')).toBeUndefined();
    expect(isPageHomedNamespace('reading-companion')).toBe(false);
    expect(FEATURE_SETTINGS_NAMESPACES.capabilities).toEqual(['brain-tools', 'agent-runner', 'tool-registry']);
    expect(pageSettingsHref('o5-adapter')).toBeUndefined();
    expect(isPageHomedNamespace('canvas')).toBe(true);
    expect(isPageHomedNamespace('interaction')).toBe(false);
    expect(featureSettingsHref('automation')).toBe('/automation?tab=perception&settings=perception');
  });

  it('readSettingsParams：本页的配置面带字段；?settings=1 落本页第一个面；别页的面不带字段', () => {
    expect(readSettingsParams('?settings=foreground-memory&settingsField=batchMaxChars', 'memory')).toEqual({ namespace: 'foreground-memory', field: 'batchMaxChars' });
    expect(readSettingsParams('?settings=1', 'memory')).toEqual({ namespace: 'memory' });
    expect(readSettingsParams('?tab=background', 'capabilities')).toBeUndefined();
    expect(readSettingsParams('settings=canvas&settingsField=x', 'memory')).toEqual({ namespace: 'memory' });
  });

  it('withoutSettingsParams：只去掉两个设置参数，保留 tab 等', () => {
    expect(withoutSettingsParams('?tab=agents&settings=agent-runner&settingsField=x')).toBe('?tab=agents');
    expect(withoutSettingsParams('?settings=memory')).toBe('');
  });
});
