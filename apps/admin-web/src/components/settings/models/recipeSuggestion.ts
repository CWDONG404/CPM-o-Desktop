/**
 * 一键「应用推荐配方」提示的状态（zustand，不持久化）：「使用」/「保存并使用」一个 MiniCPM-o 5.5 条目，协议变了又没存全配方
 * （savedModels.recipeSuggestionOf）→ 列表前台分区顶部出一条可关的提示 +「应用推荐配方」按钮（ModelListPane）。
 * 放在列表与编辑器之外：编辑器「保存并使用」成功后回到列表（编辑器卸载），提示要跟过去。
 * 每次「使用」前台条目都覆盖一次（这次不需要就清掉旧的）；只在提示的条目仍是「使用中」时显示（又切了别的条目就不再相关，见 activeSuggestion）。
 */
import { create } from 'zustand';
import type { RecipeSuggestion } from './savedModels';

export interface RecipeSuggestionState {
  suggestion: RecipeSuggestion | null;
  /** 「使用」前台条目成功后调用（undefined = 这次不需要提示，清掉旧的）。 */
  suggest(suggestion: RecipeSuggestion | undefined): void;
  dismiss(): void;
}

export const useRecipeSuggestion = create<RecipeSuggestionState>()((set) => ({
  suggestion: null,
  suggest: (suggestion) => set({ suggestion: suggestion ?? null }),
  dismiss: () => set({ suggestion: null }),
}));

/** 要显示的提示：有提示，且它的条目仍是使用中（activeId 来自 savedListModelOf）。 */
export function activeSuggestion(suggestion: RecipeSuggestion | null, activeId: string | undefined): RecipeSuggestion | undefined {
  return suggestion !== null && activeId !== undefined && suggestion.entryId === activeId ? suggestion : undefined;
}
