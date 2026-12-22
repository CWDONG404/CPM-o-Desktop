/**
 * 添加弹窗的「粘贴 JSON」方式：粘贴后即时解析（mcpImport.ts），列出 N 条预览（名称、类型、命令或 URL），可勾选批量导入。
 * 已存在的名字标「已存在，将跳过」；名称缺失 / 不合法 / 同批重名时就地填名；SSE、请求头、占位符等逐条提示。
 * 语法错误给出「第 N 行第 M 列」。
 */
import { Alert, Checkbox, Input, Tag } from 'antd';
import type { Messages } from '../../../i18n/messages';
import { useMessages } from '../../../i18n/messages';
import { isNameProblem, type McpImportCandidate, type McpImportError, type McpImportResult, type McpImportWarning } from './mcpImport';

type McpText = Messages['mcp'];

export function importErrorText(m: McpText, error: McpImportError): string {
  switch (error.kind) {
    case 'empty':
      return m.import.errors.empty;
    case 'unrecognized':
      return m.import.errors.unrecognized;
    case 'noEntries':
      return m.import.errors.noEntries;
    case 'syntax': {
      const detail = error.code === 'unexpectedChar' ? m.import.syntax.unexpectedChar(error.found ?? '') : m.import.syntax[error.code];
      return m.import.errors.syntax(error.line, error.column, detail);
    }
  }
}

export function importWarningText(m: McpText, warning: McpImportWarning, candidate: McpImportCandidate): string {
  if (warning === 'renamed') return m.import.warning.renamed(candidate.sourceName, candidate.name);
  return m.import.warning[warning];
}

/** 预览里的「命令 / URL」一栏。 */
export function candidateTarget(candidate: McpImportCandidate): string {
  return candidate.transport === 'http' ? candidate.url : [candidate.command, ...candidate.args].join(' ');
}

export interface McpImportPaneProps {
  text: string;
  onTextChange: (text: string) => void;
  result: McpImportResult | undefined;
  candidates: readonly McpImportCandidate[];
  selected: ReadonlySet<string>;
  onSelect: (key: string, on: boolean) => void;
  onRename: (key: string, name: string) => void;
  /** 用户就地改过名的条目（改名中途名称变合法也继续显示输入框）。 */
  editedKeys: ReadonlySet<string>;
  disabled?: boolean;
}

export function McpImportPane({ text, onTextChange, result, candidates, selected, onSelect, onRename, editedKeys, disabled }: McpImportPaneProps) {
  const m = useMessages().mcp;
  const importable = candidates.filter((candidate) => candidate.problem === undefined).length;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 4 }}>
      <Input.TextArea
        value={text}
        disabled={disabled}
        autoSize={{ minRows: 6, maxRows: 14 }}
        placeholder={m.import.placeholder}
        aria-label={m.import.textAria}
        spellCheck={false}
        className="cpm-mcp-mono"
        onChange={(event) => onTextChange(event.target.value)}
      />
      <span className="cpm-mcp-server-meta" style={{ whiteSpace: 'normal' }}>
        {m.import.supported}
      </span>
      {result !== undefined && !result.ok && <Alert type="error" showIcon message={importErrorText(m, result.error)} />}
      {result?.ok === true && (
        <>
          <span className="cpm-mcp-server-meta">{m.import.found(candidates.length, importable)}</span>
          <div className="cpm-mcp-import-list" role="list">
            <div className="cpm-mcp-import-row cpm-mcp-import-head" aria-hidden>
              <span />
              <span>{m.import.columnName}</span>
              <span>{m.import.columnType}</span>
              <span>{m.import.columnTarget}</span>
            </div>
            {candidates.map((candidate, index) => {
              const editableName = isNameProblem(candidate.problem) || candidate.name === '' || editedKeys.has(candidate.key);
              const notes = [
                ...(candidate.problem !== undefined && candidate.problem !== 'exists' ? [m.import.problem[candidate.problem]] : []),
                ...candidate.warnings.map((warning) => importWarningText(m, warning, candidate)),
              ];
              return (
                <div key={candidate.key} className="cpm-mcp-import-row" role="listitem" data-candidate={candidate.key}>
                  <Checkbox
                    checked={candidate.problem === undefined && selected.has(candidate.key)}
                    disabled={disabled || candidate.problem !== undefined}
                    aria-label={m.import.selectAria(candidate.name === '' ? String(index + 1) : candidate.name)}
                    onChange={(event) => onSelect(candidate.key, event.target.checked)}
                  />
                  <span style={{ minWidth: 0, display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {editableName ? (
                      <Input
                        size="small"
                        value={candidate.name}
                        disabled={disabled}
                        status={candidate.problem !== undefined && candidate.problem !== 'nameMissing' ? 'error' : undefined}
                        placeholder={m.import.namePlaceholder}
                        aria-label={m.import.nameAria(index + 1)}
                        className="cpm-mcp-mono"
                        spellCheck={false}
                        onChange={(event) => onRename(candidate.key, event.target.value)}
                      />
                    ) : (
                      <code className="cpm-mcp-mono">{candidate.name}</code>
                    )}
                    {candidate.problem === 'exists' && (
                      <Tag style={{ marginInlineEnd: 0 }} data-problem="exists">
                        {m.import.problem.exists}
                      </Tag>
                    )}
                    {!candidate.enabled && <Tag style={{ marginInlineEnd: 0 }}>{m.import.disabledTag}</Tag>}
                  </span>
                  <Tag bordered={false} style={{ marginInlineEnd: 0, justifySelf: 'start' }}>
                    {candidate.transport === 'http' ? m.form.transportHttp : m.form.transportStdio}
                  </Tag>
                  <code className="cpm-mcp-mono cpm-mcp-import-target" title={candidateTarget(candidate)}>
                    {candidateTarget(candidate)}
                  </code>
                  {notes.length > 0 && (
                    <div className="cpm-mcp-import-notes">
                      {notes.map((note) => (
                        <span key={note}>{note}</span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
