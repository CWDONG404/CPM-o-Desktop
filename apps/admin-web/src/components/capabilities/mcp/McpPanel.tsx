/**
 * 「能力 › MCP 服务」tab 的全部内容（设计 2.3）：
 * - 顶部一句说明（MCP 工具注册给后台任务模型，前台经委派使用，也可选配成前台直调）+「添加 MCP 服务」+「高级」折叠；
 * - server 列表：每个 server 一张可折叠卡，默认折叠；focusTool / focusServer 指定的那张自动展开，
 *   并把目标工具行（或卡片）滚到视口内短暂高亮；
 * - 编辑走同一个添加 / 编辑弹窗（McpServerDialog）。
 */
import { Alert, Empty, Skeleton } from 'antd';
import { useEffect, useState } from 'react';
import { useMcpServers } from '../../../hooks/useMcpServers';
import { useMessages } from '../../../i18n/messages';
import type { BrainToolInfo, McpServerStatusView } from '../../../types/api';
import { findMcpTool } from '../../../utils/mcpServer';
import { toolAnchor } from '../../settings/capabilityHomes';
import { AddMcpServerButton } from './AddMcpServerButton';
import { McpAdvanced } from './McpAdvanced';
import { McpServerCard, serverCardId } from './McpServerCard';
import { McpServerDialog } from './McpServerDialog';
import type { McpPanelProps } from './types';
import { useFocusFlash } from './useFocusFlash';
import { useMcpToolControls } from './useMcpToolControls';
import './mcp.css';

/** 深链目标所属的 server：先按已发现的工具找，找不到（server 还没连上）再看 /tools/brain 的 mcpServer。 */
export function resolveFocusServer(
  servers: readonly McpServerStatusView[],
  focusTool: string | undefined,
  focusServer: string | undefined,
  brainTool: (name: string) => BrainToolInfo | undefined,
): string | undefined {
  if (focusTool !== undefined) {
    const owner = findMcpTool(servers, focusTool)?.server.name ?? brainTool(focusTool)?.mcpServer;
    if (owner !== undefined && servers.some((server) => server.name === owner)) return owner;
  }
  return focusServer !== undefined && servers.some((server) => server.name === focusServer) ? focusServer : undefined;
}

export function McpPanel({ focusTool, focusServer, onOpenTool }: McpPanelProps) {
  const m = useMessages().mcp;
  const { serversQuery, toggleMutation, refreshMutation, deleteMutation, serversFileHint } = useMcpServers();
  const servers = serversQuery.data ?? [];
  const controls = useMcpToolControls(servers);
  const focusName = resolveFocusServer(servers, focusTool, focusServer, controls.brainTool);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(focusName !== undefined ? [focusName] : []));
  const [editing, setEditing] = useState<McpServerStatusView | undefined>(undefined);

  // 深链目标晚到（数据刚加载完 / 换了目标）：展开它所属的卡片
  useEffect(() => {
    if (focusName === undefined) return;
    setExpanded((previous) => (previous.has(focusName) ? previous : new Set([...previous, focusName])));
  }, [focusName]);

  const targetId =
    focusName === undefined
      ? undefined
      : focusTool !== undefined && findMcpTool(servers, focusTool) !== undefined
        ? toolAnchor(focusTool)
        : serverCardId(focusName);
  const flashId = useFocusFlash(targetId, focusName !== undefined && expanded.has(focusName));

  const setOpen = (name: string, open: boolean): void =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (open) next.add(name);
      else next.delete(name);
      return next;
    });

  let content: JSX.Element;
  if (serversQuery.isLoading) content = <Skeleton active title={false} paragraph={{ rows: 3 }} />;
  else if (serversQuery.error != null) {
    content = (
      <Alert
        type="info"
        showIcon
        message={m.unavailableTitle}
        description={`${m.unavailableBody}${serversQuery.error instanceof Error ? `（${serversQuery.error.message}）` : ''}`}
      />
    );
  } else if (servers.length === 0) {
    content = <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={<span>{m.empty}<br />{m.emptyHint}</span>} />;
  } else {
    content = (
      <div className="cpm-mcp-servers">
        {servers.map((server) => (
          <McpServerCard
            key={server.name}
            server={server}
            controls={controls}
            expanded={expanded.has(server.name)}
            onExpandedChange={(open) => setOpen(server.name, open)}
            toggling={toggleMutation.isPending && toggleMutation.variables?.name === server.name}
            refreshing={refreshMutation.isPending && refreshMutation.variables === server.name}
            deleting={deleteMutation.isPending && deleteMutation.variables === server.name}
            fileHint={serversFileHint}
            onToggle={(enabled) => toggleMutation.mutate({ name: server.name, enabled })}
            onRefresh={() => refreshMutation.mutate(server.name)}
            onEdit={() => setEditing(server)}
            onDelete={() => deleteMutation.mutate(server.name)}
            flashId={flashId}
            onOpenTool={onOpenTool}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="cpm-mcp-panel">
      <div className="cpm-mcp-intro">
        <span className="cpm-mcp-intro-text">
          {m.intro}
          {controls.directFailed && <span style={{ display: 'block', fontSize: 12 }}>{m.tools.directUnavailable}</span>}
        </span>
        <AddMcpServerButton type="default" />
      </div>
      <McpAdvanced />
      {content}
      <McpServerDialog open={editing !== undefined} server={editing} onClose={() => setEditing(undefined)} />
    </div>
  );
}
