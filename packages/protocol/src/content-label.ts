import { contentLabellingEnabled } from './release-profile';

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
