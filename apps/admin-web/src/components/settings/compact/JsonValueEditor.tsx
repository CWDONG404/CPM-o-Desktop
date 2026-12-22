/**
 * json / 长文本字段的小编辑器（紧凑行里「编辑 JSON」/「编辑文本」按钮点开）：Modal + TextArea + 保存时校验（json 模式解析，text 模式原样）；
 * 层级压在二级弹窗之上（JSON_EDITOR_Z_INDEX）。打开时按当前值重置草稿（关闭期间别处刷新了值也不会覆盖正在编辑的草稿）。
 */
import { useEffect, useState } from 'react';
import { Input, Modal } from 'antd';
import { useMessages } from '../../../i18n/messages';
import { FONT_UTILITY, STATUS_CRITICAL } from '../../../theme/tokens';
import { JSON_EDITOR_Z_INDEX, parseJsonDraft } from './compactModel';

const JSON_INDENT = 2;

export function toJsonText(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT) ?? '';
}

export interface JsonValueEditorProps {
  open: boolean;
  title: string;
  value: unknown;
  saving: boolean;
  /** json（缺省）：草稿按 JSON 解析后回传；text：多行长文本原样回传（系统提示词一类）。 */
  mode?: 'json' | 'text';
  /** 空文本时的占位（如自定义语种留空项「留空 = 沿用 English 默认」）。 */
  placeholder?: string;
  onCancel: () => void;
  /** 校验通过后回调解析出的值（保存由父级做，成功后父级关闭）。 */
  onSave: (parsed: unknown) => void;
}

export function JsonValueEditor({ open, title, value, saving, mode = 'json', placeholder, onCancel, onSave }: JsonValueEditorProps) {
  const m = useMessages();
  const toText = (raw: unknown): string => (mode === 'text' ? (typeof raw === 'string' ? raw : String(raw ?? '')) : toJsonText(raw));
  const [text, setText] = useState(() => toText(value));
  const [error, setError] = useState<string>();
  // 只在打开那一刻按当前值重置（依赖故意只有 open：编辑期间 value 因别的行保存而换引用，不能冲掉草稿）
  useEffect(() => {
    if (!open) return;
    setText(toText(value));
    setError(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const handleOk = (): void => {
    if (mode === 'text') {
      onSave(text);
      return;
    }
    const parsed = parseJsonDraft(text);
    if (parsed.error !== undefined) {
      setError(`${m.settings.configForm.invalidJson}：${parsed.error}`);
      return;
    }
    onSave(parsed.value);
  };

  return (
    <Modal
      open={open}
      title={title}
      onCancel={onCancel}
      onOk={handleOk}
      okText={m.common.save}
      cancelText={m.common.cancel}
      confirmLoading={saving}
      width={560}
      centered
      zIndex={JSON_EDITOR_Z_INDEX}
      destroyOnHidden
      className="cpm-cfg-json-editor"
      data-mode={mode}
    >
      <Input.TextArea
        autoSize={{ minRows: 6, maxRows: 18 }}
        value={text}
        placeholder={placeholder}
        status={error !== undefined ? 'error' : undefined}
        onChange={(event) => {
          setText(event.target.value);
          setError(undefined);
        }}
        spellCheck={false}
        style={mode === 'json' ? { fontFamily: FONT_UTILITY, fontSize: 12 } : { fontSize: 13 }}
      />
      {error !== undefined && (
        <div className="cpm-cfg-json-error" style={{ color: STATUS_CRITICAL, fontSize: 12, marginTop: 6 }}>
          {error}
        </div>
      )}
    </Modal>
  );
}
