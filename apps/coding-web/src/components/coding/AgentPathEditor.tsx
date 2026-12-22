/**
 * 给一个 agent 档位指定可执行文件（写 agent-runner.profiles.<名>.binPath）：手填，或「选择…」弹系统原生的选文件对话框
 * （POST /coding/pick-file，本机 admin-server 弹）；「恢复默认」删掉 binPath，回到按默认命令名在 PATH 与常见目录里找。
 */
import { useState } from 'react';
import { FileSearchOutlined } from '@ant-design/icons';
import { Button, Input, Space, Typography, message } from 'antd';
import { pickNativeFile } from '../../api/coding';
import { ApiError } from '../../api/http';
import { FONT_UTILITY, STATUS_CRITICAL, TEXT_SECONDARY } from '../../theme/tokens';
import { checkBinPath, type SettingsText } from './codingSettings';

interface AgentPathEditorProps {
  label: string;
  /** 输入框初值（已写的 binPath，或解析出的当前路径）。 */
  initial: string;
  /** 档位里已经写了 binPath（才显示「恢复默认」）。 */
  hasOverride: boolean;
  words: SettingsText['agents']['path'];
  saving: boolean;
  onSave: (binPath: string | undefined) => void;
  onCancel: () => void;
}

const dirOf = (file: string): string | undefined => {
  const index = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  return index > 0 ? file.slice(0, index) : undefined;
};

export function AgentPathEditor({ label, initial, hasOverride, words, saving, onSave, onCancel }: AgentPathEditorProps) {
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  const submit = (): void => {
    const check = checkBinPath(draft);
    if (!check.ok) {
      setError(words[check.reason]);
      return;
    }
    setError(null);
    onSave(check.value);
  };

  const choose = async (): Promise<void> => {
    setPicking(true);
    try {
      const start = draft.trim().startsWith('/') ? dirOf(draft.trim()) : undefined;
      const result = await pickNativeFile({ prompt: words.pickPrompt(label), ...(start !== undefined ? { startDir: start } : {}) });
      if (result.path !== undefined && result.path !== '') {
        setDraft(result.path);
        setError(null);
      }
    } catch (err) {
      void message.warning(err instanceof ApiError && err.status === 409 ? words.pickBusy : words.pickUnavailable);
    } finally {
      setPicking(false);
    }
  };

  return (
    <div className="cpm-coding-agent-path" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 0 2px 38px' }}>
      <Space.Compact style={{ width: '100%' }}>
        <Input
          size="small"
          value={draft}
          placeholder={words.placeholder}
          status={error !== null ? 'error' : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error !== null) setError(null);
          }}
          onPressEnter={submit}
          style={{ fontFamily: FONT_UTILITY, fontSize: 12 }}
          aria-label={words.edit}
        />
        <Button size="small" icon={<FileSearchOutlined />} loading={picking} onClick={() => void choose()}>
          {words.choose}
        </Button>
      </Space.Compact>
      {error !== null && <span style={{ fontSize: 12, color: STATUS_CRITICAL }}>{error}</span>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <Button size="small" type="primary" autoInsertSpace={false} loading={saving} onClick={submit}>
          {words.save}
        </Button>
        {hasOverride && (
          <Button size="small" autoInsertSpace={false} disabled={saving} onClick={() => onSave(undefined)}>
            {words.reset}
          </Button>
        )}
        <Button size="small" type="text" autoInsertSpace={false} disabled={saving} onClick={onCancel}>
          {words.cancel}
        </Button>
        <Typography.Text style={{ fontSize: 11.5, color: TEXT_SECONDARY, marginLeft: 'auto' }}>{words.hiddenHint}</Typography.Text>
      </div>
    </div>
  );
}
