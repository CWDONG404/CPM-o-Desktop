/**
 * 添加 / 编辑 MCP 服务弹窗（添加：表单 / 粘贴 JSON 两种方式，Segmented 切换；编辑：只有表单，名称只读）。
 * 保存：POST（添加，逐条导入）/ PUT（编辑），成功后提示「已添加，正在连接…」并刷新列表；
 * mcp.servers 由配置文件提供时整体置灰并说明。弹窗关闭即销毁内容（destroyOnHidden），每次打开都是新草稿。
 */
import { Alert, Button, Modal, Segmented, message } from 'antd';
import { useMemo, useState } from 'react';
import { errorText, useMcpServers } from '../../../hooks/useMcpServers';
import { useMessages } from '../../../i18n/messages';
import type { McpServerStatusView } from '../../../types/api';
import { emptyMcpForm, formToInput, serverToForm, type McpFormError, type McpFormField, type McpFormValues } from './mcpForm';
import { assessImport, candidateToInput, parseMcpImport } from './mcpImport';
import { McpImportPane } from './McpImportPane';
import { McpServerForm } from './McpServerForm';

export interface McpServerDialogProps {
  open: boolean;
  /** 编辑的 server；缺省 = 添加。 */
  server?: McpServerStatusView;
  onClose: () => void;
}

export function McpServerDialog({ open, server, onClose }: McpServerDialogProps) {
  const m = useMessages().mcp;
  return (
    <Modal
      open={open}
      title={server !== undefined ? m.dialog.editTitle(server.label) : m.dialog.addTitle}
      width={680}
      footer={null}
      destroyOnHidden
      maskClosable={false}
      onCancel={onClose}
    >
      <McpServerDialogBody server={server} onClose={onClose} />
    </Modal>
  );
}

type Mode = 'form' | 'json';

export interface McpServerDialogBodyProps {
  server?: McpServerStatusView;
  onClose: () => void;
}

/** 弹窗内容（导出给单测静态渲染：antd Modal 走 portal，不进 SSR）。 */
export function McpServerDialogBody({ server, onClose }: McpServerDialogBodyProps) {
  const m = useMessages().mcp;
  const { serversQuery, createMutation, updateMutation, serversFileHint } = useMcpServers();
  const existing = new Set((serversQuery.data ?? []).map((item) => item.name));
  const editing = server !== undefined;
  const locked = serversFileHint !== undefined;

  const [mode, setMode] = useState<Mode>('form');
  const [values, setValues] = useState<McpFormValues>(() => (server !== undefined ? serverToForm(server) : emptyMcpForm()));
  const [errors, setErrors] = useState<Partial<Record<McpFormField, McpFormError>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [text, setText] = useState('');
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [unchecked, setUnchecked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const result = useMemo(() => (text.trim() === '' ? undefined : parseMcpImport(text)), [text]);
  const candidates = result?.ok === true ? assessImport(result.entries, existing, overrides) : [];
  const chosen = candidates.filter((candidate) => candidate.problem === undefined && !unchecked.has(candidate.key));
  const selected = new Set(chosen.map((candidate) => candidate.key));

  const validate = (next: McpFormValues) => formToInput(next, server, existing);
  const patch = (change: Partial<McpFormValues>): void => {
    const next = { ...values, ...change };
    setValues(next);
    if (submitted) {
      const checked = validate(next);
      setErrors(checked.ok ? {} : checked.errors);
    }
  };

  const submitForm = async (): Promise<void> => {
    setSubmitted(true);
    const checked = validate(values);
    if (!checked.ok) {
      setErrors(checked.errors);
      return;
    }
    setBusy(true);
    try {
      if (server !== undefined) {
        await updateMutation.mutateAsync({ name: server.name, input: checked.input });
        message.success(m.toast.updated(server.name));
      } else {
        await createMutation.mutateAsync(checked.input);
        message.success(m.toast.created(checked.input.name));
      }
      onClose();
    } catch (error) {
      message.error(m.toast.saveFailed(errorText(error)));
    } finally {
      setBusy(false);
    }
  };

  /** 逐条 POST（没有批量新增接口）；失败的逐条提示，成功的合并成一条；全部成功才关弹窗。 */
  const submitImport = async (): Promise<void> => {
    setBusy(true);
    const added: string[] = [];
    for (const candidate of chosen) {
      try {
        await createMutation.mutateAsync(candidateToInput(candidate));
        added.push(candidate.name);
      } catch (error) {
        message.error(m.toast.importFailed(candidate.name, errorText(error)));
      }
    }
    setBusy(false);
    if (added.length === 1) message.success(m.toast.created(added[0] as string));
    else if (added.length > 1) message.success(m.toast.createdMany(added.length));
    if (added.length === chosen.length) onClose();
  };

  const primaryLabel = editing ? m.dialog.save : mode === 'json' ? m.dialog.importCount(chosen.length) : m.dialog.add;
  const primaryDisabled = locked || (mode === 'json' && chosen.length === 0);

  return (
    <div>
      {locked && <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={serversFileHint} />}
      {!editing && (
        <Segmented<Mode>
          block
          value={mode}
          disabled={busy}
          options={[
            { label: m.dialog.modeForm, value: 'form' },
            { label: m.dialog.modeJson, value: 'json' },
          ]}
          style={{ marginBottom: 12 }}
          onChange={setMode}
        />
      )}
      {mode === 'form' || editing ? (
        <McpServerForm values={values} errors={errors} original={server} disabled={locked || busy} onChange={patch} />
      ) : (
        <McpImportPane
          text={text}
          onTextChange={setText}
          result={result}
          candidates={candidates}
          selected={selected}
          editedKeys={new Set(Object.keys(overrides))}
          disabled={locked || busy}
          onSelect={(key, on) =>
            setUnchecked((previous) => {
              const next = new Set(previous);
              if (on) next.delete(key);
              else next.add(key);
              return next;
            })
          }
          onRename={(key, name) => setOverrides((previous) => ({ ...previous, [key]: name }))}
        />
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
        <Button onClick={onClose} disabled={busy}>
          {m.dialog.cancel}
        </Button>
        <Button
          type="primary"
          loading={busy}
          disabled={primaryDisabled}
          onClick={() => void (mode === 'json' && !editing ? submitImport() : submitForm())}
        >
          {primaryLabel}
        </Button>
      </div>
    </div>
  );
}
