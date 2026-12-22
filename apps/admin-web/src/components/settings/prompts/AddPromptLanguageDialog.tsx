/**
 * 「添加语种」弹窗（设置 › 系统提示词 › 语种切换旁的「+ 添加语种」）：单列表单——
 *   语言标签（BCP 47，如 ja-JP；输入时用 customPromptLanguageTagIssue 实时校验，格式 / 与内置同 tag / 重复三种错误各一句）
 *   显示名（可空 = 用标签）/ 固定段基准（中文 / English，默认 English）/ 初始内容（留空沿用基准，或复制 中文 / English 当前的两段）。
 * 层级压在设置主弹窗之上（ADVANCED_MODAL_Z_INDEX）；打开时重置草稿；提交由父级写回整个数组，成功后父级关闭并切到新语种。
 */
import { useEffect, useState } from 'react';
import { Form, Input, Modal, Radio } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { PROMPT_LANGUAGE_BASES, type CustomPromptLanguage, type PromptLanguageBase } from '../../../utils/promptLanguages';
import { ADVANCED_MODAL_Z_INDEX } from '../compact/compactModel';
import { EMPTY_LANGUAGE_DRAFT, baseLabelOf, canSubmitDraft, customLanguageFromDraft, draftTagIssue, tagIssueText, type NewLanguageDraft } from './promptsModel';

export interface AddPromptLanguageDialogProps {
  open: boolean;
  /** 已有的自定义语种（查重）。 */
  custom: readonly CustomPromptLanguage[];
  /** interaction 面当前值表（「复制初始内容」取内置语种两键的现值）。 */
  values: Readonly<Record<string, unknown>>;
  /** 可复制的内置语种（老服务端没有英文两键时只有中文）。 */
  copyBases: readonly PromptLanguageBase[];
  saving: boolean;
  onCancel(): void;
  onSubmit(item: CustomPromptLanguage): void;
}

export function AddPromptLanguageDialog({ open, custom, values, copyBases, saving, onCancel, onSubmit }: AddPromptLanguageDialogProps) {
  const t = useMessages().settings.prompts;
  const m = useMessages();
  const [draft, setDraft] = useState<NewLanguageDraft>(EMPTY_LANGUAGE_DRAFT);
  useEffect(() => {
    if (open) setDraft(EMPTY_LANGUAGE_DRAFT);
  }, [open]);
  const issue = draftTagIssue(draft, custom);
  const submittable = canSubmitDraft(draft, custom);
  const patch = (next: Partial<NewLanguageDraft>): void => setDraft((current) => ({ ...current, ...next }));
  const submit = (): void => {
    if (!submittable || saving) return;
    onSubmit(customLanguageFromDraft(draft, values));
  };
  return (
    <Modal
      open={open}
      title={t.dialog.title}
      okText={t.dialog.ok}
      cancelText={m.common.cancel}
      okButtonProps={{ disabled: !submittable }}
      confirmLoading={saving}
      onOk={submit}
      onCancel={onCancel}
      zIndex={ADVANCED_MODAL_Z_INDEX}
      width={480}
      centered
      destroyOnHidden
      className="cpm-prompt-add-language"
    >
      <Form layout="vertical" requiredMark={false} style={{ marginTop: 12 }} onFinish={submit}>
        <Form.Item
          label={t.dialog.tag}
          validateStatus={issue !== undefined ? 'error' : undefined}
          help={issue !== undefined ? <span data-issue={issue}>{tagIssueText(issue, t)}</span> : t.dialog.tagExtra}
        >
          <Input autoFocus value={draft.locale} placeholder={t.dialog.tagPlaceholder} maxLength={35} onChange={(event) => patch({ locale: event.target.value })} onPressEnter={submit} spellCheck={false} />
        </Form.Item>
        <Form.Item label={t.dialog.label}>
          <Input value={draft.label} placeholder={t.dialog.labelPlaceholder} maxLength={40} onChange={(event) => patch({ label: event.target.value })} onPressEnter={submit} />
        </Form.Item>
        <Form.Item label={t.dialog.base} extra={t.baseHelp}>
          <Radio.Group value={draft.base} optionType="button" onChange={(event) => patch({ base: event.target.value as PromptLanguageBase })} options={PROMPT_LANGUAGE_BASES.map((base) => ({ value: base, label: baseLabelOf(base) }))} />
        </Form.Item>
        <Form.Item label={t.dialog.copyFrom} style={{ marginBottom: 0 }}>
          <Radio.Group
            value={draft.copyFrom}
            onChange={(event) => patch({ copyFrom: event.target.value as NewLanguageDraft['copyFrom'] })}
            style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
            options={[{ value: 'none', label: t.dialog.copyNone }, ...copyBases.map((base) => ({ value: base, label: t.dialog.copyFromLanguage(baseLabelOf(base)) }))]}
          />
        </Form.Item>
      </Form>
    </Modal>
  );
}
