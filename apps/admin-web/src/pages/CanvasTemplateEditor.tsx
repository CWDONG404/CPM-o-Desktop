/**
 * 画布模板新建 / 编辑弹窗（pages/CanvasTemplatesPage 的「新建模板」与详情页「编辑」）：
 * 自定义页填 HTML/CSS/JS，预设只填数据示例；数据示例留空 = 免数据画板。
 * 文案来自 i18n 文案包的 canvas.editor；编辑的始终是**原始记录**（官方模板的展示层翻译不写回库里）。
 */
import React from 'react';
import { Input, Modal, Select, message } from 'antd';
import { useMessages } from '../i18n/messages';
import { FONT_UTILITY, SURFACE_SUBTLE, TEXT_SECONDARY } from '../theme/tokens';
import type { CanvasMessages } from './canvasOfficial';
import { isOfficialTemplate, useCanvases, type CanvasTemplateRecord } from '../store/canvases';
import { kindOf, kindOptions, type KindValue } from './canvasTemplateMeta';

type EditorMessages = CanvasMessages['editor'];

/** 新建自定义页时预填的骨架：接口调用固定，里面的人话跟界面语言走。 */
const customHtmlSkeleton = (words: EditorMessages): string => `<div id="app">${words.skeletonGreeting}</div>`;
const customJsSkeleton = (words: EditorMessages): string => `// ${words.skeletonNoteData}
// ${words.skeletonNoteApi}
CANVAS.onData(function (d) {
  if (d) document.getElementById('app').textContent = JSON.stringify(d);
});`;

/** 自定义页说明里的接口名按等宽字排出来（名字是机器契约，各语言同形）。 */
const API_TOKENS = ['CANVAS.data', 'onData', 'emit', 'height'] as const;

function withApiTokens(text: string): React.ReactNode[] {
  const pattern = API_TOKENS.map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const parts = text.split(new RegExp(`(${pattern})`, 'g'));
  return parts.map((part, index) =>
    (API_TOKENS as readonly string[]).includes(part) ? <code key={index}>{part}</code> : <React.Fragment key={index}>{part}</React.Fragment>,
  );
}

// ─── 新建 / 编辑表单 ───────────────────────────────────────────

export interface EditorState {
  record: CanvasTemplateRecord | null; // null=新建
  name: string;
  kind: KindValue;
  html: string;
  css: string;
  js: string;
  dataExample: string; // JSON 文本；空串=null（免数据画板）
}

export function editorFrom(record: CanvasTemplateRecord | null, words: EditorMessages): EditorState {
  if (record === null) {
    return { record: null, name: '', kind: 'custom', html: customHtmlSkeleton(words), css: '', js: customJsSkeleton(words), dataExample: '' };
  }
  const code = record.source.kind === 'custom' ? record.source.code : undefined;
  return {
    record,
    name: record.name,
    kind: kindOf(record),
    html: code?.html ?? '',
    css: code?.css ?? '',
    js: code?.js ?? '',
    dataExample: record.dataExample === null || record.dataExample === undefined ? '' : JSON.stringify(record.dataExample, null, 2),
  };
}

export function EditorModal({ state, onClose }: { state: EditorState | null; onClose(): void }) {
  const canvas = useMessages().canvas;
  const words = canvas.editor;
  const createTemplate = useCanvases((store) => store.createTemplate);
  const updateTemplate = useCanvases((store) => store.updateTemplate);
  const [draft, setDraft] = React.useState<EditorState | null>(state);
  React.useEffect(() => setDraft(state), [state]);
  if (draft === null) return null;
  const isNew = draft.record === null;
  const patch = (part: Partial<EditorState>): void => setDraft((prev) => (prev === null ? prev : { ...prev, ...part }));

  const save = async (): Promise<void> => {
    if (draft.name.trim() === '') {
      void message.warning(words.nameRequired);
      return;
    }
    let dataExample: unknown = null;
    if (draft.dataExample.trim() !== '') {
      try {
        dataExample = JSON.parse(draft.dataExample);
      } catch {
        void message.warning(words.badJson);
        return;
      }
    }
    const source =
      draft.kind === 'custom'
        ? {
            kind: 'custom',
            code: {
              html: draft.html,
              ...(draft.css.trim() !== '' ? { css: draft.css } : {}),
              ...(draft.js.trim() !== '' ? { js: draft.js } : {}),
            },
          }
        : { kind: 'preset', preset: draft.kind };
    try {
      if (isNew) await createTemplate({ name: draft.name.trim(), source, dataExample });
      else await updateTemplate(draft.record!.id, { name: draft.name.trim(), source, dataExample });
      void message.success(isNew ? words.created : words.saved);
      onClose();
    } catch (error) {
      void message.error(String(error instanceof Error ? error.message : error));
    }
  };

  const mono = { fontFamily: FONT_UTILITY, fontSize: 12 };
  return (
    <Modal
      open
      onCancel={onClose}
      onOk={() => void save()}
      okText={isNew ? words.create : words.save}
      cancelText={words.cancel}
      width="min(860px, 94vw)"
      style={{ top: 36 }}
      destroyOnHidden
      title={isNew ? words.titleNew : words.titleEdit(draft.record!.id)}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxHeight: '70vh', overflowY: 'auto', paddingRight: 4 }}>
        {draft.record !== null && isOfficialTemplate(draft.record) && (
          <div style={{ fontSize: 11.5, color: TEXT_SECONDARY, background: SURFACE_SUBTLE, borderRadius: 6, padding: '4px 8px' }}>{words.officialNote}</div>
        )}
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Input placeholder={words.namePlaceholder} value={draft.name} onChange={(event) => patch({ name: event.target.value })} style={{ flex: 1, minWidth: 200 }} />
          <Select
            value={draft.kind}
            options={kindOptions(canvas)}
            onChange={(value) => patch({ kind: value as KindValue })}
            disabled={!isNew}
            style={{ width: 230 }}
            title={isNew ? undefined : words.kindLocked}
          />
        </div>
        {draft.kind === 'custom' && (
          <>
            <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{withApiTokens(words.customHint)}</div>
            <Input.TextArea rows={7} value={draft.html} onChange={(event) => patch({ html: event.target.value })} placeholder={words.htmlPlaceholder} style={mono} />
            <Input.TextArea rows={4} value={draft.css} onChange={(event) => patch({ css: event.target.value })} placeholder={words.cssPlaceholder} style={mono} />
            <Input.TextArea rows={7} value={draft.js} onChange={(event) => patch({ js: event.target.value })} placeholder={words.jsPlaceholder} style={mono} />
          </>
        )}
        <div style={{ fontSize: 11, color: TEXT_SECONDARY }}>{words.dataHint}</div>
        <Input.TextArea
          rows={draft.kind === 'custom' ? 4 : 8}
          value={draft.dataExample}
          onChange={(event) => patch({ dataExample: event.target.value })}
          placeholder={draft.kind === 'custom' ? words.dataPlaceholderCustom : words.dataPlaceholderPreset}
          style={mono}
        />
      </div>
    </Modal>
  );
}
