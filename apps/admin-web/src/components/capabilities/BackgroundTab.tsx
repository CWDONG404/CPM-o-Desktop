/**
 * 「后台工具」tab（设计 cap-design.md §2.2）：只列内建（按用途分组）与已批准 / 已启用的热注册工具；
 * **MCP 工具不在这里平铺**——顶部一条汇总 + 去「MCP 服务」tab 的入口（按服务管理）。
 * 主开关：有 brain-tools 原生键写它（后台层被单独关掉时警示 + 恢复），否则写三层后台层；
 * 次要徽标只表达数据：需授权 / 按需装载 / 定义体积（> 3000 字符）；可用性 ok 只给淡色点，缺密钥 / 不可用给 tag + 去配置。
 * 底部「去配置（brain-tools）」打开本页设置抽屉并落到 brain-tools（X2：工具服务参数的家在能力页）。
 */
import { RightOutlined } from '@ant-design/icons';
import { Alert, Empty, Skeleton, Tag, Typography } from 'antd';
import { useMemo } from 'react';
import { Link } from 'react-router-dom';
import type { BrainToolInfo } from '../../types/api';
import { useMessages } from '../../i18n/messages';
import { SectionCard } from '../SectionCard';
import { FeatureSettingsLink } from '../settings/feature/FeatureSettingsLink';
import { NativeToolSwitch } from '../tools/NativeToolSwitch';
import { useMcpSummary } from './mcp';
import { capabilityTabHref } from './capabilityTabs';
import { backgroundRows, type BackgroundRow } from './capabilityModel';
import { AvailabilityMark, LayerOffTag, LayerSwitch, ToolBadges } from './RowControls';
import { ToolGroup, ToolRow } from './ToolRow';
import { groupBackgroundTools } from './toolGroups';
import { backgroundMainSwitch, layerOverridden } from './toolSwitchRules';
import { useBrainToolsQuery, useCapabilityLocks, useDynamicToolsQuery } from './useCapabilityData';
import { useLayerControls, type LayerControls } from './useLayerControls';

function BuiltinRow({ tool, controls, onOpen }: { tool: BrainToolInfo; controls: LayerControls; onOpen: (name: string) => void }) {
  const t = useMessages().capabilities.row;
  const main = backgroundMainSwitch(tool);
  const overridden = layerOverridden(main, controls.entry(tool.name));
  const control =
    main.kind === 'native' ? (
      <NativeToolSwitch namespace={main.namespace} fieldKey={main.key} label={tool.name} hint={t.switchHint.nativeBackground} />
    ) : (
      <LayerSwitch name={tool.name} layer="background" controls={controls} />
    );
  const meta = (
    <>
      <ToolBadges tool={tool} />
      {overridden && <LayerOffTag name={tool.name} layer="background" controls={controls} />}
      <AvailabilityMark availability={tool.availability} />
    </>
  );
  return <ToolRow name={tool.name} description={tool.description} meta={meta} control={control} onOpen={onOpen} />;
}

function DynamicRow({ row, controls, onOpen }: { row: Extract<BackgroundRow, { kind: 'dynamic' }>; controls: LayerControls; onOpen: (name: string) => void }) {
  const t = useMessages().capabilities;
  const meta = (
    <>
      {row.dynamic.status === 'approved' && <Tag color="blue">{t.dynamic.status.approved}</Tag>}
      {row.dynamic.risk !== 'low' && <Tag color={row.dynamic.risk === 'high' ? 'red' : 'orange'}>{t.dynamic.risk[row.dynamic.risk]}</Tag>}
      {row.brain !== undefined && <ToolBadges tool={row.brain} />}
      {row.brain !== undefined && <AvailabilityMark availability={row.brain.availability} />}
    </>
  );
  return (
    <ToolRow
      name={row.name}
      description={row.brain?.description ?? row.dynamic.description}
      meta={meta}
      control={<LayerSwitch name={row.name} layer="background" controls={controls} />}
      onOpen={onOpen}
    />
  );
}

export function BackgroundTab({ onOpenTool }: { onOpenTool: (name: string) => void }) {
  const t = useMessages().capabilities;
  const brainQuery = useBrainToolsQuery();
  const dynamicQuery = useDynamicToolsQuery();
  const mcp = useMcpSummary();
  const locks = useCapabilityLocks();
  const rows = useMemo(() => backgroundRows(brainQuery.data, dynamicQuery.data), [brainQuery.data, dynamicQuery.data]);
  const names = useMemo(() => [...rows.builtin, ...rows.dynamic].map((row) => row.name), [rows]);
  const dynamicNames = useMemo(() => new Set(rows.dynamic.map((row) => row.name)), [rows]);
  const controls = useLayerControls(names, dynamicNames, locks.switches);

  if (brainQuery.error != null) return <Alert type="info" showIcon message={t.background.loadErrorTitle} description={t.background.loadErrorDescription} />;
  if (brainQuery.isLoading) return <Skeleton active paragraph={{ rows: 8 }} />;
  const builtin = rows.builtin.flatMap((row) => (row.kind === 'builtin' ? [row.brain] : []));
  const dynamic = rows.dynamic.flatMap((row) => (row.kind === 'dynamic' ? [row] : []));
  return (
    <SectionCard bodyStyle={{ padding: '10px 6px' }}>
      <p className="cap-pane-hint">{t.background.hint}</p>
      {(mcp.tools > 0 || mcp.servers > 0) && (
        <div className="cap-note" data-role="mcp-summary" style={{ margin: '0 10px 12px' }}>
          <span>{t.background.mcpSummary(mcp.tools, mcp.servers)}</span>
          <Link to={capabilityTabHref('mcp')}>
            {t.background.mcpSummaryAction} <RightOutlined style={{ fontSize: 10 }} />
          </Link>
        </div>
      )}
      {builtin.length === 0 && dynamic.length === 0 && <Empty description={t.background.empty} />}
      {groupBackgroundTools(builtin).map((group) => (
        <ToolGroup key={group.key} id={`group-${group.key}`} title={t.groups[group.key]} count={group.tools.length}>
          {group.tools.map((tool) => (
            <BuiltinRow key={tool.name} tool={tool} controls={controls} onOpen={onOpenTool} />
          ))}
        </ToolGroup>
      ))}
      {dynamic.length > 0 && (
        <ToolGroup id="group-dynamic" title={t.groups.dynamic} hint={t.groups.dynamicHint} count={dynamic.length}>
          {dynamic.map((row) => (
            <DynamicRow key={row.name} row={row} controls={controls} onOpen={onOpenTool} />
          ))}
        </ToolGroup>
      )}
      <Typography.Paragraph type="secondary" style={{ fontSize: 12, margin: '12px 10px 0' }}>
        {t.background.serviceParams}
        <FeatureSettingsLink namespace="brain-tools" style={{ marginInlineStart: 4 }}>
          {t.background.serviceParamsLink}
        </FeatureSettingsLink>
      </Typography.Paragraph>
    </SectionCard>
  );
}
