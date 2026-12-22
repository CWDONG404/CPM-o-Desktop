/**
 * 分组内容面挂载时把「分组标题 + 一句描述」设成右侧解释面板的兜底内容（没有悬停条目时显示），卸载时清掉。
 * 各 pane 自己调用（契约：各 pane 挂载时 setFallback）；SettingsModalBody 另有一道「pane 没设就补上」的兜底。
 */
import { useEffect } from 'react';
import { useSettingsHelp } from '../../../store/settingsHelp';

export function useSectionHelpFallback(section: { label: string; description: string }): void {
  const setFallback = useSettingsHelp((state) => state.setFallback);
  useEffect(() => {
    setFallback({ title: section.label, ...(section.description !== '' ? { text: section.description } : {}) });
    return () => setFallback(null);
  }, [section.label, section.description, setFallback]);
}
