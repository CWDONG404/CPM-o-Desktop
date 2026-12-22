/**
 * MCP tab 顶部的「高级」折叠：统一 Bearer Token（mcp.apiKey，可选）与启动预热（mcp.prewarm）。
 * 写 PUT /config/mcp {values: {apiKey} | {prewarm}}（useConfigMutation，config_history 留痕）；
 * 由配置文件提供时置灰并用 fileLockHint 指明文件（服务端同样 400 拒写）。Token 只显示脱敏形态，输入框永远从空开始。
 */
import { Button, Collapse, Input, Space, Switch, Tag, Tooltip, message } from 'antd';
import { useState } from 'react';
import { useConfig, useConfigMutation } from '../../../hooks/useConfig';
import { errorText } from '../../../hooks/useMcpServers';
import { useMessages } from '../../../i18n/messages';
import { TEXT_SECONDARY } from '../../../theme/tokens';
import { fileLockHint } from '../../ConfigForm';

/** secret 字段脱敏形态（{set, masked}）的防御性读取（与 ConfigForm 同款契约）。 */
export function readSecret(value: unknown): { set: boolean; masked: string } {
  if (typeof value === 'object' && value !== null) {
    const shaped = value as { set?: unknown; masked?: unknown };
    return { set: shaped.set === true, masked: typeof shaped.masked === 'string' ? shaped.masked : '' };
  }
  return { set: false, masked: '' };
}

const help = { fontSize: 12, lineHeight: 1.6, color: TEXT_SECONDARY, margin: '4px 0 0' } as const;
const rowLabel = { fontSize: 13, fontWeight: 500, minWidth: 128 } as const;

export function McpAdvanced() {
  const m = useMessages().mcp;
  const { data } = useConfig('mcp');
  const mutation = useConfigMutation('mcp');
  const [draft, setDraft] = useState('');
  const secret = readSecret(data?.fields.find((field) => field.key === 'apiKey')?.value);
  const prewarmField = data?.fields.find((field) => field.key === 'prewarm');
  const tokenHint = fileLockHint(data, ['apiKey']);
  const prewarmHint = fileLockHint(data, ['prewarm']);
  const savingKey = mutation.isPending ? Object.keys(mutation.variables ?? {})[0] : undefined;

  const save = (values: Record<string, unknown>, done: string): void =>
    mutation.mutate(values, {
      onSuccess: () => {
        message.success(done);
        setDraft('');
      },
      onError: (error) => message.error(m.toast.saveFailed(errorText(error))),
    });

  const saveToken = (): void => {
    if (draft.trim() === '') return;
    save({ apiKey: draft.trim() }, m.toast.tokenSaved);
  };

  const body = (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingInlineStart: 4 }}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <span style={rowLabel}>{m.advanced.token}</span>
          {secret.set ? (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Tag color="green" style={{ marginInlineEnd: 0 }}>
                {m.advanced.tokenSet}
              </Tag>
              <code className="cpm-mcp-mono">{secret.masked}</code>
            </span>
          ) : (
            <Tag style={{ marginInlineEnd: 0 }}>{m.advanced.tokenUnset}</Tag>
          )}
          <Tooltip title={tokenHint}>
            {/* span 承接 Tooltip 的 ref 与悬停事件（Space.Compact 不转发 ref） */}
            <span style={{ display: 'inline-flex' }}>
              <Space.Compact style={{ width: 320 }}>
                <Input.Password
                  size="small"
                  autoComplete="new-password"
                  value={draft}
                  disabled={tokenHint !== undefined}
                  placeholder={secret.set ? m.advanced.tokenReplacePlaceholder : m.advanced.tokenPlaceholder}
                  aria-label={m.advanced.tokenAria}
                  onChange={(event) => setDraft(event.target.value)}
                  onPressEnter={saveToken}
                />
                <Button
                  size="small"
                  type="primary"
                  loading={savingKey === 'apiKey' && draft !== ''}
                  disabled={draft.trim() === '' || tokenHint !== undefined}
                  onClick={saveToken}
                >
                  {m.advanced.tokenSave}
                </Button>
              </Space.Compact>
            </span>
          </Tooltip>
          {secret.set && (
            <Button
              size="small"
              type="text"
              disabled={tokenHint !== undefined}
              loading={savingKey === 'apiKey' && draft === ''}
              onClick={() => save({ apiKey: '' }, m.toast.tokenCleared)}
            >
              {m.advanced.tokenClear}
            </Button>
          )}
        </div>
        <p style={help}>{m.advanced.tokenHelp}</p>
      </div>
      {prewarmField !== undefined && (
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span style={rowLabel}>{m.advanced.prewarm}</span>
            <Tooltip title={prewarmHint}>
              <Switch
                size="small"
                checked={prewarmField.value === true}
                loading={savingKey === 'prewarm'}
                disabled={prewarmHint !== undefined}
                aria-label={m.advanced.prewarmAria}
                onChange={(on) => save({ prewarm: on }, on ? m.toast.prewarmOn : m.toast.prewarmOff)}
              />
            </Tooltip>
          </div>
          <p style={help}>{m.advanced.prewarmHelp}</p>
        </div>
      )}
    </div>
  );

  return (
    <Collapse
      ghost
      size="small"
      items={[
        {
          key: 'advanced',
          label: (
            <span>
              {m.advanced.title}
              <span style={{ ...help, margin: 0, marginInlineStart: 8 }}>{m.advanced.summary}</span>
            </span>
          ),
          children: body,
        },
      ]}
    />
  );
}
