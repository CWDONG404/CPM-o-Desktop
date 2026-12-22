/** Shared provenance for generated content. This is the application's metadata schema,
 * not a claim of certification against a regulatory file-format standard. */
import { contentLabellingEnabled } from './release-profile';

export const AI_CONTENT_LABEL = 'AI 生成';
export const CONTENT_LABEL_SCHEMA = 'cpmo.content-provenance.v1';
export interface ContentProvenance {
  schema: typeof CONTENT_LABEL_SCHEMA;
  source: 'ai_generated' | 'mixed';
  label: typeof AI_CONTENT_LABEL;
  software: 'CPM-o Desktop';
  contentId: string;
  sessionId?: string;
}
export function contentProvenance(contentId: string, source: ContentProvenance['source'] = 'ai_generated', sessionId?: string): ContentProvenance {
  return { schema: CONTENT_LABEL_SCHEMA, source, label: AI_CONTENT_LABEL, software: 'CPM-o Desktop', contentId, ...(sessionId !== undefined ? { sessionId } : {}) };
}

/**
 * 按发行口径产出来源标识：本发行不承担境内发行合规义务时回 undefined，调用方据此整体省略该字段。
 * 备案编号不在这里——它属于发行方，住在 release-profile.ts 的 `compliance.filings`。
 */
export function contentProvenanceIfLabelled(
  contentId: string,
  source: ContentProvenance['source'] = 'ai_generated',
  sessionId?: string,
): ContentProvenance | undefined {
  return contentLabellingEnabled() ? contentProvenance(contentId, source, sessionId) : undefined;
}
