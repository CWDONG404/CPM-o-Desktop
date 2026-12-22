/**
 * 「添加 MCP 服务」按钮 + 添加弹窗（表单 / 粘贴 JSON）。页头用 primary，MCP tab 顶部用 default。
 * mcp.servers 由配置文件提供时置灰，tooltip 指明文件（服务端同样 400 拒写）。
 */
import { PlusOutlined } from '@ant-design/icons';
import { Button, Tooltip } from 'antd';
import { useState } from 'react';
import { useMcpServers } from '../../../hooks/useMcpServers';
import { useMessages } from '../../../i18n/messages';
import { McpServerDialog } from './McpServerDialog';
import './mcp.css';

export function AddMcpServerButton({ type = 'primary' }: { type?: 'primary' | 'default' }): JSX.Element | null {
  const m = useMessages().mcp;
  const [open, setOpen] = useState(false);
  const { serversFileHint } = useMcpServers();
  return (
    <>
      <Tooltip title={serversFileHint}>
        <Button type={type} icon={<PlusOutlined />} disabled={serversFileHint !== undefined} onClick={() => setOpen(true)}>
          {m.addServer}
        </Button>
      </Tooltip>
      <McpServerDialog open={open} onClose={() => setOpen(false)} />
    </>
  );
}
