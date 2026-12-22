/**
 * server 卡片展开后的工具清单：工具多于 8 个时显示搜索框；「全部启用 / 全部停用」一次批量写 background 层
 * （搜索时只作用于当前列出的工具，并写明范围）；表头右侧标出两个固定位「后台」「前台直调」，与每行开关对齐。
 */
import { SearchOutlined } from '@ant-design/icons';
import { Button, Input } from 'antd';
import { useState } from 'react';
import { useMessages } from '../../../i18n/messages';
import type { McpServerStatusView } from '../../../types/api';
import { filterMcpTools, stripMcpDescriptionPrefix } from '../../../utils/mcpServer';
import { toolAnchor } from '../../settings/capabilityHomes';
import { McpToolRow } from './McpToolRow';
import type { McpToolControls } from './useMcpToolControls';

/** 多于这么多个工具才显示搜索框。 */
export const TOOL_SEARCH_THRESHOLD = 8;

export interface McpToolListProps {
  server: McpServerStatusView;
  controls: McpToolControls;
  /** 正在高亮的元素 id（深链定位）。 */
  flashId?: string;
  onOpenTool?: (toolName: string) => void;
}

export function McpToolList({ server, controls, flashId, onOpenTool }: McpToolListProps) {
  const m = useMessages().mcp;
  const [query, setQuery] = useState('');
  /** 正在执行的整组动作（只让点的那个按钮转圈）。 */
  const [bulk, setBulk] = useState<'on' | 'off' | undefined>(undefined);
  if (server.tools.length === 0) return <div className="cpm-mcp-note">{m.server.noTools[server.state]}</div>;

  const searchable = server.tools.length > TOOL_SEARCH_THRESHOLD;
  const tools = searchable ? filterMcpTools(server.tools, query) : server.tools;
  const names = tools.map((tool) => tool.registeredName);
  const states = names.map(controls.background);
  const bulkBlocked = controls.backgroundBlocked !== undefined || states.some((state) => state === undefined) || names.length === 0;
  const filtered = searchable && query.trim() !== '';
  const runBulk = (which: 'on' | 'off'): void => {
    setBulk(which);
    void controls.setBackground(names, which === 'on').finally(() => setBulk(undefined));
  };

  return (
    <div>
      <div className="cpm-mcp-tools-toolbar">
        {searchable && (
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined aria-hidden />}
            value={query}
            placeholder={m.tools.searchPlaceholder}
            aria-label={m.tools.searchAria}
            style={{ width: 220 }}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
        <Button
          size="small"
          disabled={bulkBlocked || states.every((state) => state === true) || (controls.bulkPending && bulk !== 'on')}
          loading={bulk === 'on'}
          data-bulk="on"
          onClick={() => runBulk('on')}
        >
          {m.tools.enableAll}
        </Button>
        <Button
          size="small"
          disabled={bulkBlocked || states.every((state) => state === false) || (controls.bulkPending && bulk !== 'off')}
          loading={bulk === 'off'}
          data-bulk="off"
          onClick={() => runBulk('off')}
        >
          {m.tools.disableAll}
        </Button>
        {filtered && <span className="cpm-mcp-server-meta">{m.tools.bulkFiltered(names.length)}</span>}
        <span className="cpm-mcp-slots" aria-hidden>
          <span className="cpm-mcp-slot">{m.tools.columnBackground}</span>
          {controls.directAvailable && <span className="cpm-mcp-slot">{m.tools.columnDirect}</span>}
        </span>
      </div>
      {tools.length === 0 ? (
        <div className="cpm-mcp-note">{m.tools.noMatch}</div>
      ) : (
        tools.map((tool) => {
          const name = tool.registeredName;
          const brain = controls.brainTool(name);
          const description = tool.description !== '' ? tool.description : stripMcpDescriptionPrefix(brain?.description ?? '');
          return (
            <McpToolRow
              key={name}
              tool={tool}
              description={description}
              background={controls.background(name)}
              backgroundBlocked={controls.backgroundBlocked}
              backgroundPending={controls.backgroundPending(name)}
              onBackground={(on) => void controls.setBackground([name], on)}
              direct={
                controls.directAvailable
                  ? {
                      on: controls.direct(name),
                      pending: controls.directPending(name),
                      locked: controls.directLocked,
                      busy: controls.directWriting,
                      onChange: (on) => void controls.setDirect(name, on),
                    }
                  : undefined
              }
              needsAuthorization={controls.needsAuthorization(name)}
              flash={flashId === toolAnchor(name)}
              onOpen={onOpenTool !== undefined ? () => onOpenTool(name) : undefined}
            />
          );
        })
      )}
    </div>
  );
}
