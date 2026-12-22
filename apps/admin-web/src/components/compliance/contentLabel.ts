/**
 * AI 内容标识（admin-web 唯一一份）。
 *
 * 前端约定不对 @cpmo/protocol 做运行时依赖（tsc 出的 CJS，vite 不转换），值在此镜像 protocol content-label.ts；
 * 类型从 protocol 来：两边字面量不一致时 tsc 直接报错，防止漂移。
 *
 * 备案编号不在这里——它属于发行方，住在 release-profile.ts 的 `compliance.filings`。
 */
import type { AI_CONTENT_LABEL as ProtocolAiContentLabel, ContentProvenance } from '@cpmo/protocol';
import { RELEASE_PROFILE } from '../../release-profile';

export const AI_CONTENT_LABEL: typeof ProtocolAiContentLabel = 'AI 生成';

/**
 * 本发行要不要做内容标识（显式身份标签与隐式来源标识同一个判断）。
 * 镜像 protocol 的 contentLabellingEnabled；两边都只读发行口径数据，不认发行版身份。
 *
 * 这是构建期数据，不是用户开关：产品面没有、也不许有关掉标识的设置项。
 */
export function contentLabellingEnabled(): boolean {
  return RELEASE_PROFILE.compliance !== null;
}

export function contentProvenance(contentId: string, source: ContentProvenance['source'] = 'ai_generated'): ContentProvenance {
  return { schema: 'cpmo.content-provenance.v1', source, label: AI_CONTENT_LABEL, software: 'CPM-o Desktop', contentId };
}

/**
 * 按发行口径产出来源标识：本发行不承担境内发行合规义务时回 undefined，调用方据此**整体省略**该字段
 * （而不是写一个空壳）。镜像 protocol 的 contentProvenanceIfLabelled。
 */
export function contentProvenanceIfLabelled(contentId: string, source: ContentProvenance['source'] = 'ai_generated'): ContentProvenance | undefined {
  return contentLabellingEnabled() ? contentProvenance(contentId, source) : undefined;
}
