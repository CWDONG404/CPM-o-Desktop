/**
 * 一个 MCP server 一张可折叠卡（默认折叠，展开状态由 McpPanel 管）：
 * - 卡头：显示名、name（mono）、传输 tag、状态 tag、「后台已启用 x / y」、「前台直调 n」（n > 0 才显示）、启停开关、更多菜单（刷新 / 编辑 / 删除）；
 * - 卡头下一行：「后台可用 · 经 delegate_task 委派」+ 端点 / 启动命令；degraded 时再加一行错误摘要 +「重试」；
 * - 删除走 Popconfirm，写明「会断开并注销其 N 个工具」。
 * 点卡头空白处（开关 / 菜单除外）展开或折叠；展开按钮带 aria-expanded，键盘可用。
 */
import { DeleteOutlined, EditOutlined, MoreOutlined, ReloadOutlined, RightOutlined, WarningFilled } from '@ant-design/icons';
import { Button, Dropdown, Popconfirm, Switch, Tag, Tooltip } from 'antd';
import type { MenuProps } from 'antd';
import { useState, type MouseEvent } from 'react';
import { useMessages } from '../../../i18n/messages';
import { STATUS_WARNING } from '../../../theme/tokens';
import type { McpServerState, McpServerStatusView } from '../../../types/api';
import { serverTransportText } from '../../../utils/mcpServer';
import { McpToolList } from './McpToolList';
import type { McpToolControls } from './useMcpToolControls';

/** 连接态徽标颜色（数据不是装饰：green / blue / orange 语义唯一）。 */
const STATE_COLOR: Record<McpServerState, string | undefined> = {
  connected: 'green',
  connecting: 'blue',
  degraded: 'orange',
  idle: undefined,
  disabled: undefined,
};

export const serverCardId = (name: string): string => `mcp-server-${name}`;

export interface McpServerCardProps {
  server: McpServerStatusView;
  controls: McpToolControls;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  toggling: boolean;
  refreshing: boolean;
  deleting: boolean;
  /** mcp.servers 由配置文件提供时的提示（启停 / 编辑 / 删除置灰）。 */
  fileHint?: string;
  onToggle: (enabled: boolean) => void;
  onRefresh: () => void;
  onEdit: () => void;
  onDelete: () => void;
  flashId?: string;
  onOpenTool?: (toolName: string) => void;
}

const stop = (event: MouseEvent): void => event.stopPropagation();

export function McpServerCard(props: McpServerCardProps) {
  const { server, controls, expanded, onExpandedChange, fileHint, flashId } = props;
  const m = useMessages().mcp;
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const counts = controls.counts(server);
  const transport = serverTransportText(server);
  const locked = fileHint !== undefined;
  const cardId = serverCardId(server.name);
  const bodyId = `${cardId}-tools`;

  const menu: MenuProps = {
    items: [
      { key: 'refresh', icon: <ReloadOutlined />, label: m.server.refresh, disabled: !server.enabled || props.refreshing },
      { key: 'edit', icon: <EditOutlined />, label: m.server.edit, disabled: locked },
      { type: 'divider' },
      { key: 'delete', icon: <DeleteOutlined />, label: m.server.delete, danger: true, disabled: locked },
    ],
    onClick: ({ key, domEvent }) => {
      domEvent.stopPropagation();
      if (key === 'refresh') props.onRefresh();
      else if (key === 'edit') props.onEdit();
      else if (key === 'delete') setConfirmingDelete(true);
    },
  };

  return (
    <section
      id={cardId}
      className={['cpm-mcp-server', expanded ? 'is-open' : '', flashId === cardId ? 'is-flash' : ''].filter(Boolean).join(' ')}
      data-server={server.name}
    >
      <div className="cpm-mcp-server-head" onClick={() => onExpandedChange(!expanded)}>
        <button type="button" className="cpm-mcp-server-toggle" aria-expanded={expanded} aria-controls={expanded ? bodyId : undefined}>
          <RightOutlined className="cpm-mcp-chevron" aria-hidden />
          <span className="cpm-mcp-server-label">{server.label}</span>
          <code className="cpm-mcp-mono">{server.name}</code>
        </button>
        <Tag bordered={false} style={{ marginInlineEnd: 0 }}>
          {transport.kind}
        </Tag>
        <Tag color={STATE_COLOR[server.state]} style={{ marginInlineEnd: 0 }} data-state={server.state}>
          {m.state[server.state]}
        </Tag>
        {counts.total > 0 && (
          <span className="cpm-mcp-server-meta" data-meta="background">
            {counts.backgroundOn !== undefined ? m.server.backgroundEnabled(counts.backgroundOn, counts.total) : m.server.toolTotal(counts.total)}
          </span>
        )}
        {counts.direct > 0 && (
          <span className="cpm-mcp-server-meta" data-meta="direct">
            · {m.server.directCount(counts.direct)}
          </span>
        )}
        <span className="cpm-mcp-server-controls" onClick={stop}>
          <Tooltip title={fileHint}>
            <Switch
              size="small"
              checked={server.enabled}
              loading={props.toggling}
              disabled={locked}
              aria-label={m.server.toggleAria(server.name)}
              onChange={props.onToggle}
            />
          </Tooltip>
          <Popconfirm
            open={confirmingDelete}
            onOpenChange={(open) => {
              if (!open) setConfirmingDelete(false);
            }}
            title={m.server.deleteTitle(server.label)}
            description={m.server.deleteBody(server.toolCount)}
            okText={m.server.deleteOk}
            cancelText={m.dialog.cancel}
            okButtonProps={{ danger: true, loading: props.deleting }}
            onConfirm={() => {
              setConfirmingDelete(false);
              props.onDelete();
            }}
            onCancel={() => setConfirmingDelete(false)}
          >
            <span>
              <Dropdown menu={menu} trigger={['click']} placement="bottomRight">
                <Tooltip title={m.server.more}>
                  <Button type="text" size="small" icon={<MoreOutlined />} aria-label={m.server.moreAria(server.name)} />
                </Tooltip>
              </Dropdown>
            </span>
          </Popconfirm>
        </span>
      </div>
      <div className="cpm-mcp-server-sub">
        {m.server.backgroundVia} · <code className="cpm-mcp-mono" title={transport.detail}>{transport.detail}</code>
      </div>
      {server.state === 'degraded' && (
        <div className="cpm-mcp-server-error" role="status">
          <WarningFilled style={{ color: STATUS_WARNING, flex: 'none' }} aria-hidden />
          <span className="cpm-mcp-server-error-text" title={server.lastError}>
            {server.lastError ?? m.server.degradedFallback}
          </span>
          <Button size="small" loading={props.refreshing} onClick={props.onRefresh}>
            {m.server.retry}
          </Button>
        </div>
      )}
      {expanded && (
        <div id={bodyId} className="cpm-mcp-server-body">
          <McpToolList server={server} controls={controls} flashId={flashId} onOpenTool={props.onOpenTool} />
        </div>
      )}
    </section>
  );
}
