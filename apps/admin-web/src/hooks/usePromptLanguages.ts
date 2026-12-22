/**
 * 可选提示词语种（GET /interaction/prompt-languages；设置 › 系统提示词的语种切换与开始页「语种」下拉共用）。
 * languages 恒有值：接口没到 / 出错 / 老服务端时回落内置两种（中文 / English）；known 只在接口真回来时才有
 * （据此判断存的语种偏好是否已被删——不知道时不判删）。
 */
import { useQuery } from '@tanstack/react-query';
import { fetchPromptLanguages } from '../api/admin';
import { BUILTIN_PROMPT_LANGUAGES, PROMPT_LANGUAGES_QUERY_KEY, type PromptLanguageInfo } from '../utils/promptLanguages';

const STALE_MS = 30_000;

export interface PromptLanguagesView {
  languages: readonly PromptLanguageInfo[];
  known: readonly PromptLanguageInfo[] | undefined;
  isLoading: boolean;
}

export function usePromptLanguages(): PromptLanguagesView {
  const query = useQuery({ queryKey: PROMPT_LANGUAGES_QUERY_KEY, queryFn: fetchPromptLanguages, staleTime: STALE_MS, retry: false });
  return { languages: query.data ?? BUILTIN_PROMPT_LANGUAGES, known: query.data, isLoading: query.isLoading };
}
