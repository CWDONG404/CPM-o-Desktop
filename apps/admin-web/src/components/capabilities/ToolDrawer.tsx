/**
 * 工具详情抽屉（设计 cap-design.md §2.6；任何工具名都能打开，含 MCP 工具——McpPanel 的 onOpenTool 也开它）。
 * 标题：工具名 + 来源 tag（内建 / MCP·<server> / 热注册），右上角关闭；内容三段：它做什么 / 在哪里可用 / 运行信息。
 * 数据按名从 ['tools','foreground'] / ['tools','brain'] / ['tools','dynamic'] 里找（MCP 工具的 BrainToolInfo 也在 brain 面里）。
 * 同名工具（calculate 等前后台各一份）的描述与参数 schema 都按打开它的 tab 取对应那一份。
 */
import { CloseOutlined } from '@ant-design/icons';
import { Drawer, Empty, Skeleton, Tag, Tooltip } from 'antd';
import { useMemo } from 'react';
import type { BrainToolInfo, DynamicToolView } from '../../types/api';
import { useForegroundDirect } from '../../hooks/useForegroundDirect';
import { useMessages } from '../../i18n/messages';
import { toolSchemaOf } from './capabilityModel';
import type { CapabilityTab } from './capabilityTabs';
import { ToolAvailabilitySection } from './ToolAvailabilitySection';
import { ToolDescriptionSection } from './ToolDescriptionSection';
import { ToolRuntimeSection } from './ToolRuntimeSection';
import { useBrainToolsQuery, useCapabilityLocks, useDynamicToolsQuery, useForegroundToolsQuery } from './useCapabilityData';
import { useLayerControls } from './useLayerControls';
import './capabilities.css';

export interface ToolDrawerTarget {
  name: string;
  /** 从哪个 tab 打开的（同名工具取哪一份描述）。 */
  origin: CapabilityTab;
}

const EMPTY: ReadonlySet<string> = new Set();

function SourceTag({ brain, dynamic }: { brain?: BrainToolInfo; dynamic?: DynamicToolView }) {
  const t = useMessages().capabilities.drawer.source;
  if (brain?.source === 'mcp') return <Tag data-source="mcp">{t.mcp(brain.mcpServer ?? '?')}</Tag>;
  if (brain?.source === 'dynamic' || dynamic !== undefined) return <Tag data-source="dynamic">{t.dynamic}</Tag>;
  return <Tag data-source="builtin">{t.builtin}</Tag>;
}

function ToolDrawerTitle({ name }: { name: string }) {
  const brain = useBrainToolsQuery().data?.find((tool) => tool.name === name);
  const dynamic = useDynamicToolsQuery().data?.find((tool) => tool.name === name);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <code className="cap-mono" style={{ fontSize: 13 }}>
        {name}
      </code>
      <SourceTag brain={brain} dynamic={dynamic} />
    </span>
  );
}

export function ToolDetail({ name, origin, onGoMcp }: ToolDrawerTarget & { onGoMcp: () => void }) {
  const t = useMessages().capabilities.drawer;
  const foregroundQuery = useForegroundToolsQuery();
  const brainQuery = useBrainToolsQuery();
  const dynamicQuery = useDynamicToolsQuery();
  const direct = useForegroundDirect();
  const locks = useCapabilityLocks(direct.fileLocked);
  const foreground = foregroundQuery.data?.find((tool) => tool.name === name);
  const brain = brainQuery.data?.find((tool) => tool.name === name);
  const dynamic = dynamicQuery.data?.find((tool) => tool.name === name);
  const isDynamic = dynamic !== undefined || brain?.source === 'dynamic';
  const names = useMemo(() => [name], [name]);
  const dynamicNames = useMemo(() => (isDynamic ? new Set([name]) : EMPTY), [isDynamic, name]);
  const controls = useLayerControls(names, dynamicNames, locks.switches);

  if (foreground === undefined && brain === undefined && dynamic === undefined) {
    return foregroundQuery.isLoading || brainQuery.isLoading ? <Skeleton active /> : <Empty description={t.notFound} />;
  }
  const foregroundFirst = origin === 'foreground' ? foreground?.description : brain?.description;
  const description = foregroundFirst ?? brain?.description ?? foreground?.description ?? dynamic?.description ?? '';
  return (
    <div className="cap-drawer" data-tool={name}>
      <ToolDescriptionSection name={name} description={description} shared={foreground !== undefined && foreground.source !== 'direct' && brain !== undefined} lockHint={locks.descriptions} />
      <ToolAvailabilitySection name={name} foreground={foreground} brain={brain} dynamic={dynamic} controls={controls} directLock={locks.direct} />
      <ToolRuntimeSection foreground={foreground} brain={brain} schema={toolSchemaOf(origin, foreground, brain)} onGoMcp={onGoMcp} />
    </div>
  );
}

export interface ToolDrawerProps {
  target: ToolDrawerTarget | null;
  onClose: () => void;
  /** 「在『MCP 服务』里查看」：关抽屉并切到 MCP tab 定位该工具。 */
  onGoMcp: (tool: string) => void;
}

export function ToolDrawer({ target, onClose, onGoMcp }: ToolDrawerProps) {
  const t = useMessages().capabilities.drawer;
  return (
    <Drawer
      open={target !== null}
      onClose={onClose}
      width={560}
      destroyOnHidden
      closable={{
        placement: 'end',
        'aria-label': t.close,
        closeIcon: (
          <Tooltip title={t.close}>
            <CloseOutlined />
          </Tooltip>
        ),
      }}
      title={target !== null ? <ToolDrawerTitle name={target.name} /> : null}
    >
      {target !== null && <ToolDetail name={target.name} origin={target.origin} onGoMcp={() => onGoMcp(target.name)} />}
    </Drawer>
  );
}
