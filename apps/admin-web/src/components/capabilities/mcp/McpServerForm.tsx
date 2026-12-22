/**
 * 添加 / 编辑弹窗的「表单」方式（受控；值与 McpServerInput 的互转在 mcpForm.ts）：
 * 显示名 → 名称自动生成 slug（用户改过名称就不再跟随；编辑时名称只读）；类型 HTTP / stdio；
 * HTTP：URL + 鉴权头（脱敏输入；编辑时留空 = 不变，已设置的可「清除」）；
 * stdio：命令 + 参数（多行一行一个，或一行按 shell 规则拆分）+ 环境变量（编辑时已存的值不回显，留空沿用）。
 */
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { Button, Form, Input, Segmented, Tooltip } from 'antd';
import { useMessages } from '../../../i18n/messages';
import {
  parseArgsText,
  slugifyServerName,
  type McpFormError,
  type McpFormField,
  type McpFormOriginal,
  type McpFormValues,
  type McpTransport,
} from './mcpForm';

export interface McpServerFormProps {
  values: McpFormValues;
  errors: Partial<Record<McpFormField, McpFormError>>;
  /** 编辑时的原视图（名称只读、哪些密钥已存）；新增时缺省。 */
  original?: McpFormOriginal;
  disabled?: boolean;
  onChange: (patch: Partial<McpFormValues>) => void;
}

/** 端点看着像 SSE（…/sse）：后端只走 Streamable HTTP，提示一句。 */
const SSE_URL = /\/sse\/?(?:[?#].*)?$/;

const mono = { fontFamily: "'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace", fontSize: 12.5 } as const;

export function McpServerForm({ values, errors, original, disabled, onChange }: McpServerFormProps) {
  const mcp = useMessages().mcp;
  const f = mcp.form;
  const editing = original !== undefined;
  const storedEnv = new Set(original?.envKeys ?? []);
  const authStored = editing && original.authHeaderSet === true;
  const errorOf = (field: McpFormField): string | undefined => {
    const code = errors[field];
    return code === undefined ? undefined : f.errors[code];
  };
  /** 校验错误走 help（红字），固定说明走 extra（出错时也不消失）。 */
  const item = (field: McpFormField, extra?: string) => {
    const error = errorOf(field);
    return { validateStatus: error !== undefined ? ('error' as const) : undefined, help: error, extra };
  };

  const onLabel = (label: string): void => {
    // 名称还跟着显示名（空 / 等于旧显示名的 slug）时继续跟随；用户改过名称就不动它
    const follow = !editing && (values.name === '' || values.name === slugifyServerName(values.label));
    onChange(follow ? { label, name: slugifyServerName(label) } : { label });
  };
  const autoNamed = !editing && values.label !== '' && values.name !== '' && values.name === slugifyServerName(values.label);
  const parsedArgs = parseArgsText(values.argsText);
  const argsHelp = parsedArgs.ok && parsedArgs.args.length > 0 ? f.argsParsed(parsedArgs.args.length) : undefined;

  const setEnv = (index: number, patch: Partial<McpFormValues['env'][number]>): void =>
    onChange({ env: values.env.map((row, at) => (at === index ? { ...row, ...patch } : row)) });

  return (
    <Form layout="vertical" component="div" disabled={disabled} requiredMark={false} style={{ marginTop: 4 }}>
      <Form.Item label={f.label}>
        <Input value={values.label} placeholder={f.labelPlaceholder} maxLength={120} onChange={(event) => onLabel(event.target.value)} />
      </Form.Item>
      <Form.Item label={f.name} {...item('name', editing ? f.nameReadonly : autoNamed ? `${f.nameAuto} ${f.nameHelp}` : f.nameHelp)}>
        <Input
          value={values.name}
          disabled={editing || disabled}
          style={mono}
          maxLength={64}
          spellCheck={false}
          onChange={(event) => onChange({ name: event.target.value })}
        />
      </Form.Item>
      <Form.Item label={f.transport} extra={values.transport === 'http' ? f.transportHttpHint : f.transportStdioHint}>
        <Segmented<McpTransport>
          value={values.transport}
          options={[
            { label: f.transportHttp, value: 'http' },
            { label: f.transportStdio, value: 'stdio' },
          ]}
          onChange={(transport) => onChange({ transport })}
        />
      </Form.Item>
      {values.transport === 'http' ? (
        <>
          <Form.Item label={f.url} {...item('url', SSE_URL.test(values.url.trim()) ? mcp.import.warning.sseAsHttp : undefined)}>
            <Input value={values.url} placeholder={f.urlPlaceholder} style={mono} spellCheck={false} onChange={(event) => onChange({ url: event.target.value })} />
          </Form.Item>
          <Form.Item label={f.authHeader} extra={values.clearAuthHeader ? f.authHeaderWillClear : f.authHeaderHelp}>
            <div style={{ display: 'flex', gap: 8 }}>
              <Input.Password
                value={values.authHeader}
                autoComplete="new-password"
                disabled={values.clearAuthHeader || disabled}
                placeholder={authStored ? f.authHeaderKeep : f.authHeaderPlaceholder}
                aria-label={f.authHeader}
                onChange={(event) => onChange({ authHeader: event.target.value })}
              />
              {authStored &&
                (values.clearAuthHeader ? (
                  <Button onClick={() => onChange({ clearAuthHeader: false })}>{f.authHeaderUndo}</Button>
                ) : (
                  <Button aria-label={f.authHeaderClearAria} onClick={() => onChange({ clearAuthHeader: true, authHeader: '' })}>
                    {f.authHeaderClear}
                  </Button>
                ))}
            </div>
          </Form.Item>
        </>
      ) : (
        <>
          <Form.Item label={f.command} {...item('command')}>
            <Input value={values.command} placeholder={f.commandPlaceholder} style={mono} spellCheck={false} onChange={(event) => onChange({ command: event.target.value })} />
          </Form.Item>
          <Form.Item label={f.args} {...item('argsText', argsHelp)}>
            <Input.TextArea
              value={values.argsText}
              placeholder={f.argsPlaceholder}
              autoSize={{ minRows: 2, maxRows: 8 }}
              style={mono}
              spellCheck={false}
              onChange={(event) => onChange({ argsText: event.target.value })}
            />
          </Form.Item>
          <Form.Item label={f.env} {...item('env', f.envHelp)}>
            {values.env.map((row, index) => (
              <div key={index} className="cpm-mcp-env-row">
                <Input
                  value={row.key}
                  placeholder={f.envKey}
                  aria-label={f.envKey}
                  style={{ ...mono, flex: '0 0 40%' }}
                  spellCheck={false}
                  onChange={(event) => setEnv(index, { key: event.target.value })}
                />
                <Input.Password
                  value={row.value}
                  autoComplete="new-password"
                  placeholder={storedEnv.has(row.key.trim()) ? f.envKeep : f.envValue}
                  aria-label={f.envValue}
                  onChange={(event) => setEnv(index, { value: event.target.value })}
                />
                <Tooltip title={f.envRemoveAria(row.key)}>
                  <Button
                    type="text"
                    icon={<DeleteOutlined />}
                    aria-label={f.envRemoveAria(row.key)}
                    onClick={() => onChange({ env: values.env.filter((_, at) => at !== index) })}
                  />
                </Tooltip>
              </div>
            ))}
            <Button type="dashed" size="small" icon={<PlusOutlined />} onClick={() => onChange({ env: [...values.env, { key: '', value: '' }] })}>
              {f.envAdd}
            </Button>
          </Form.Item>
        </>
      )}
    </Form>
  );
}
