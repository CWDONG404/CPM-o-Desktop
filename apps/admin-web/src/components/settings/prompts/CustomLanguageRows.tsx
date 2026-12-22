/**
 * 系统提示词组里「自定义语种」的编辑行（选中自定义语种时替代内置语种的两行）：
 *   语言标签（只读）/ 显示名 / 固定段基准 / 语音模型任务提示词 / 委派纪律 / 删除语种。
 * 每次改动都由父级把整个 interaction.customPromptLanguages 数组写回（onPatch / onRemove）；这里只出行与控件。
 * 任务提示词 / 委派纪律留空 = 沿用固定段基准语种那份：名称旁标「沿用 English 默认」，编辑弹窗里同样给占位；有内容时标「已自定义」，可一键清空。
 * 值由配置文件提供（readonly）时控件全部禁用。
 */
import { useEffect, useState } from 'react';
import { CheckOutlined } from '@ant-design/icons';
import { Button, Input, Popconfirm, Select, Tag } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { FONT_UTILITY } from '../../../theme/tokens';
import { PROMPT_LANGUAGE_BASES, type CustomPromptLanguage, type PromptLanguageBase } from '../../../utils/promptLanguages';
import { JsonValueEditor } from '../compact/JsonValueEditor';
import { SettingRow } from '../compact/SettingRow';
import { CONTROL_WIDTH } from '../compact/CompactFieldRow';
import { baseLabelOf } from './promptsModel';

type TextKey = 'taskPrompt' | 'delegationContract';

export interface CustomLanguageRowsProps {
  item: CustomPromptLanguage;
  readonly: boolean;
  saving: boolean;
  /** 最近一次保存成功的行（名称旁闪「✓ 已保存」）。 */
  savedKey: string | null;
  onPatch(patch: Partial<Omit<CustomPromptLanguage, 'locale'>>, rowKey: string, onDone?: () => void): void;
  onRemove(): void;
}

function SavedMark({ show }: { show: boolean }) {
  const m = useMessages();
  if (!show) return null;
  return (
    <span className="cpm-cfg-saved">
      <CheckOutlined /> {m.settings.compact.saved}
    </span>
  );
}

function PromptTextRow({ item, field, label, help, disabled, saving, saved, onSave }: { item: CustomPromptLanguage; field: TextKey; label: string; help: string; disabled: boolean; saving: boolean; saved: boolean; onSave(next: string, onDone?: () => void): void }) {
  const m = useMessages();
  const t = m.settings.prompts;
  const [open, setOpen] = useState(false);
  const value = item[field];
  const base = baseLabelOf(item.base);
  const customized = value.trim() !== '';
  return (
    <SettingRow
      className="cpm-cfg-row cpm-cfg-kind-string"
      data-key={`custom:${field}`}
      label={label}
      helpTitle={label}
      help={help}
      meta={
        <>
          <Tag className="cpm-prompt-inherit" data-customized={customized ? '1' : '0'} color={customized ? 'green' : undefined} style={{ margin: 0 }}>
            {customized ? t.customized : t.inherited(base)}
          </Tag>
          <SavedMark show={saved} />
        </>
      }
      control={
        <>
          {customized && (
            <Popconfirm title={t.clearHint} okText={t.clear} cancelText={m.common.cancel} onConfirm={() => onSave('')}>
              <Button size="small" type="text" disabled={disabled || saving}>
                {t.clear}
              </Button>
            </Popconfirm>
          )}
          <Button size="small" disabled={disabled || saving} onClick={() => setOpen(true)}>
            {t.edit}
          </Button>
          <JsonValueEditor
            mode="text"
            open={open}
            title={t.editTitle(label, item.label.trim() || item.locale)}
            value={value}
            placeholder={t.editPlaceholder(base)}
            saving={saving}
            onCancel={() => setOpen(false)}
            onSave={(next) => onSave(typeof next === 'string' ? next : String(next ?? ''), () => setOpen(false))}
          />
        </>
      }
    />
  );
}

export function CustomLanguageRows({ item, readonly, saving, savedKey, onPatch, onRemove }: CustomLanguageRowsProps) {
  const m = useMessages();
  const t = m.settings.prompts;
  const [labelDraft, setLabelDraft] = useState<string | undefined>(undefined);
  // 服务端值变了（保存成功 / 别处改了 / 换了语种）：草稿让位
  useEffect(() => setLabelDraft(undefined), [item.label, item.locale]);
  const disabled = readonly || saving;
  const commitLabel = (): void => {
    if (labelDraft === undefined || labelDraft.trim() === item.label.trim()) return;
    onPatch({ label: labelDraft.trim() }, 'label');
  };
  return (
    <div className="cpm-cfg-rows cpm-prompt-custom-rows" data-locale={item.locale}>
      <SettingRow
        className="cpm-cfg-row"
        data-key="custom:locale"
        label={t.tagField}
        helpTitle={t.tagField}
        help={t.tagHelp}
        control={<code style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}>{item.locale}</code>}
      />
      <SettingRow
        className="cpm-cfg-row"
        data-key="custom:label"
        label={t.labelField}
        helpTitle={t.labelField}
        help={t.labelHelp}
        meta={<SavedMark show={savedKey === 'label'} />}
        control={
          <Input
            size="small"
            style={{ width: CONTROL_WIDTH.text }}
            value={labelDraft ?? item.label}
            placeholder={item.locale}
            disabled={disabled}
            onChange={(event) => setLabelDraft(event.target.value)}
            onBlur={commitLabel}
            onPressEnter={commitLabel}
            aria-label={t.labelField}
          />
        }
      />
      <SettingRow
        className="cpm-cfg-row"
        data-key="custom:base"
        label={t.baseField}
        helpTitle={t.baseField}
        help={t.baseHelp}
        meta={<SavedMark show={savedKey === 'base'} />}
        control={
          <Select<PromptLanguageBase>
            size="small"
            style={{ width: CONTROL_WIDTH.select }}
            value={item.base}
            disabled={disabled}
            options={PROMPT_LANGUAGE_BASES.map((base) => ({ value: base, label: baseLabelOf(base) }))}
            onChange={(base) => onPatch({ base }, 'base')}
            aria-label={t.baseField}
          />
        }
      />
      <PromptTextRow item={item} field="taskPrompt" label={t.taskPrompt} help={t.taskPromptHelp} disabled={readonly} saving={saving} saved={savedKey === 'taskPrompt'} onSave={(next, onDone) => onPatch({ taskPrompt: next }, 'taskPrompt', onDone)} />
      <PromptTextRow
        item={item}
        field="delegationContract"
        label={t.delegationContract}
        help={t.delegationContractHelp}
        disabled={readonly}
        saving={saving}
        saved={savedKey === 'delegationContract'}
        onSave={(next, onDone) => onPatch({ delegationContract: next }, 'delegationContract', onDone)}
      />
      <SettingRow
        className="cpm-cfg-row cpm-prompt-remove"
        data-key="custom:remove"
        label={t.remove}
        helpTitle={t.remove}
        help={t.removeHelp}
        control={
          <Popconfirm title={t.removeConfirm(item.label.trim() || item.locale)} okText={t.removeOk} okButtonProps={{ danger: true }} cancelText={m.common.cancel} onConfirm={onRemove}>
            <Button size="small" danger disabled={disabled}>
              {t.remove}
            </Button>
          </Popconfirm>
        }
      />
    </div>
  );
}
