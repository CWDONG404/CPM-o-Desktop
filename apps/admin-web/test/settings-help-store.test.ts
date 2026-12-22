/**
 * 右侧解释面板的内容源（store/settingsHelp.ts）：publish / clear / setFallback 三个动作与 shownHelpEntry 的取舍（悬停条目 > 分组兜底 > null）。
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearHelp, publishHelp, shownHelpEntry, useSettingsHelp } from '../src/store/settingsHelp';

beforeEach(() => {
  useSettingsHelp.setState({ entry: null, fallback: null });
});

describe('store/settingsHelp', () => {
  it('初始两者皆空 → 面板无内容；setFallback 后显示兜底；publish 后悬停条目优先；clear 回落到兜底；兜底清掉后又为空', () => {
    expect(shownHelpEntry(useSettingsHelp.getState())).toBeNull();
    useSettingsHelp.getState().setFallback({ title: '对话', text: '分组描述' });
    expect(shownHelpEntry(useSettingsHelp.getState())).toEqual({ title: '对话', text: '分组描述' });
    publishHelp({ title: '端点', text: '服务地址', meta: [{ label: '键', value: 'demo.endpoint' }] });
    expect(useSettingsHelp.getState().entry).toEqual({ title: '端点', text: '服务地址', meta: [{ label: '键', value: 'demo.endpoint' }] });
    expect(shownHelpEntry(useSettingsHelp.getState())?.title).toBe('端点');
    clearHelp();
    expect(useSettingsHelp.getState().entry).toBeNull();
    expect(shownHelpEntry(useSettingsHelp.getState())?.title).toBe('对话');
    useSettingsHelp.getState().setFallback(null);
    expect(shownHelpEntry(useSettingsHelp.getState())).toBeNull();
  });

  it('publish 整体替换上一条（不合并 meta）；clear 不动兜底', () => {
    useSettingsHelp.getState().setFallback({ title: '任务与工具' });
    publishHelp({ title: 'A', text: 'a', meta: [{ label: 'k', value: 'v' }] });
    publishHelp({ title: 'B' });
    expect(useSettingsHelp.getState().entry).toEqual({ title: 'B' });
    clearHelp();
    expect(useSettingsHelp.getState().fallback).toEqual({ title: '任务与工具' });
  });
});
