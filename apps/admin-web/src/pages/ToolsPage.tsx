/**
 * 「能力」页（/capabilities）薄壳：页头（主操作「添加 MCP 服务」）、总览条、五个 tab、工具详情抽屉、深链。
 *
 * 设计留痕（UI 规范 §8；2026-10-15 改版，设计 /tmp/cpm-ux-review-1015/cap-design.md）：
 * - 主题 = 前台语音模型 / 后台任务模型各自拿什么工具；受众 = 要开源、面向开发者——保留工具 id、来源、可用性、按需装载、
 *   定义体积、授权需求，但分层呈现：行上只有一个主开关，细节进抽屉；
 * - 改版前的问题：后台表把全部 MCP 工具平铺（3 个 server 时 66 行）、skill 层与重复的 AND 闸并排成四个开关、逐工具一条 GET、
 *   前台只列 10 个固定工具、文案中文硬编码。现在：MCP 只在「MCP 服务」tab 按服务管理，后台 tab 顶部一条汇总；
 *   每个工具一个主开关（规则见 capabilities/toolSwitchRules.ts），skill 层不出现；三层开关批量读写；前台列出热注册投影与前台直调；全部走 i18n。
 * - 深链：`?tab=<foreground|background|mcp|agents|dynamic>` + 旧区块 hash + `#tool-<name>`（解析见 capabilities/capabilityTabs.ts），
 *   只渲染当前 tab，切到目标 tab 且数据就绪后再定位（useAnchorScroll）。
 *
 * 数据：GET /tools/foreground、/tools/brain、/tools/dynamic、/agents（四个查询各 tab 共用），MCP 数字来自 MCP 区块的 useMcpSummary。
 * 设置（X2）：页头「设置」（在「添加 MCP 服务」旁）开本页抽屉——brain-tools 工具服务参数 / agent-runner 子智能体原始配置 / tool-registry 热注册；
 * 地址 ?settings= 与 ?tab= / hash 并存（叠加、去掉都不动 tab 与锚点，只开关抽屉不触发重新定位）。子智能体区块、后台工具行与工具详情里
 * 指向这三个面的「去配置」都打开本页抽屉并定位字段；从工具详情点过去时详情先让位，关掉设置抽屉后回到详情。
 */
import { Badge, Tabs, Tooltip } from 'antd';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { PageHeader } from '../components/PageHeader';
import { LoadError, PageLoading } from '../components/LoadState';
import { CAPABILITY_SECTIONS } from '../components/settings/capabilityHomes';
import { AgentsSection } from '../components/tools/AgentsSection';
import { useAnchorScroll } from '../components/tools/useAnchorScroll';
import { AddMcpServerButton, McpPanel, useMcpSummary } from '../components/capabilities/mcp';
import { BackgroundTab } from '../components/capabilities/BackgroundTab';
import { CapabilityOverview } from '../components/capabilities/CapabilityOverview';
import { DynamicTab } from '../components/capabilities/DynamicTab';
import { ForegroundTab } from '../components/capabilities/ForegroundTab';
import { ToolDrawer, type ToolDrawerTarget } from '../components/capabilities/ToolDrawer';
import { CAPABILITY_TABS, isCapabilityTab, type CapabilityTab } from '../components/capabilities/capabilityTabs';
import { buildOverview, capabilityCatalogs, tabBadges } from '../components/capabilities/capabilityModel';
import { useAgentProfilesQuery, useBrainToolsQuery, useDynamicToolsQuery, useForegroundToolsQuery } from '../components/capabilities/useCapabilityData';
import { useCapabilityRoute } from '../components/capabilities/useCapabilityRoute';
import { FeatureSettingsButton, FeatureSettingsDrawer, useFeatureSettings } from '../components/settings/feature';
import { useMessages } from '../i18n/messages';

function TabLabel({ label, count, badge }: { label: string; count?: number; badge?: ReactNode }) {
  return (
    <span className="cap-tab-label">
      {label}
      {count !== undefined && <span className="cap-tab-count">{count}</span>}
      {badge}
    </span>
  );
}

export default function ToolsPage() {
  const m = useMessages();
  const t = m.capabilities;
  const page = m.pageSettings.pages.capabilities;
  const settings = useFeatureSettings('capabilities');
  const foregroundQuery = useForegroundToolsQuery();
  const brainQuery = useBrainToolsQuery();
  const dynamicQuery = useDynamicToolsQuery();
  const agentsQuery = useAgentProfilesQuery();
  const mcp = useMcpSummary();
  const catalogs = useMemo(() => capabilityCatalogs(foregroundQuery.data, brainQuery.data, dynamicQuery.data), [foregroundQuery.data, brainQuery.data, dynamicQuery.data]);
  const { target, trigger, selectTab, goTo } = useCapabilityRoute(catalogs);
  const [drawer, setDrawer] = useState<ToolDrawerTarget | null>(null);
  const openDrawer = useCallback((name: string) => setDrawer({ name, origin: target.tab }), [target.tab]);
  const settled = !foregroundQuery.isLoading && !brainQuery.isLoading;
  const tabReady = settled && (target.tab !== 'dynamic' || !dynamicQuery.isLoading) && (target.tab !== 'agents' || !agentsQuery.isLoading);
  useAnchorScroll({ anchor: target.anchor, ready: tabReady, trigger: `${trigger}:${target.tab}` });

  const header = (
    <PageHeader
      title={t.title}
      description={t.description}
      extra={
        <>
          <FeatureSettingsButton settings={settings} title={page.title} />
          <AddMcpServerButton type="primary" />
        </>
      }
    />
  );
  const settingsDrawer = <FeatureSettingsDrawer feature="capabilities" open={settings.open} onClose={settings.close} focus={settings.focus} title={page.title} description={page.description} />;
  if (foregroundQuery.isLoading && brainQuery.isLoading) return <PageLoading />;
  // 工具目录都读不到时也留着页头与「设置」：工具服务参数 / 子智能体原始配置 / 热注册只在这里能改
  if (foregroundQuery.error != null && brainQuery.error != null) {
    return (
      <div>
        {header}
        <LoadError title={t.loadErrorTitle} error={foregroundQuery.error} onRetry={() => void foregroundQuery.refetch()} />
        {settingsDrawer}
      </div>
    );
  }

  const data = { foreground: foregroundQuery.data, brain: brainQuery.data, dynamic: dynamicQuery.data, agents: agentsQuery.data?.profiles };
  const badges = tabBadges(data, mcp);
  const content: Record<CapabilityTab, () => ReactNode> = {
    foreground: () => <ForegroundTab onOpenTool={openDrawer} />,
    background: () => <BackgroundTab onOpenTool={openDrawer} />,
    mcp: () => <McpPanel focusTool={target.focusTool} focusServer={target.focusServer} onOpenTool={openDrawer} />,
    agents: () => <AgentsSection />,
    dynamic: () => <DynamicTab onOpenTool={openDrawer} />,
  };
  const badgeOf: Partial<Record<CapabilityTab, ReactNode>> = {
    ...(badges.mcpDegraded > 0
      ? {
          mcp: (
            <Tooltip title={t.tabs.mcpDegraded(badges.mcpDegraded)}>
              <Badge status="warning" aria-label={t.tabs.mcpDegraded(badges.mcpDegraded)} data-badge="mcp-degraded" />
            </Tooltip>
          ),
        }
      : {}),
    ...(badges.dynamicPending > 0
      ? { dynamic: <Badge count={badges.dynamicPending} size="small" title={t.tabs.dynamicPending(badges.dynamicPending)} data-badge="dynamic-pending" /> }
      : {}),
  };
  const countOf = (key: CapabilityTab): number | undefined => (key === 'mcp' && (mcp.isLoading || mcp.error != null) ? undefined : badges.counts[key]);
  const items = CAPABILITY_TABS.map((key) => ({
    key,
    label: <TabLabel label={t.tabs[key]} count={countOf(key)} badge={badgeOf[key]} />,
    // 只挂当前 tab：行 id 在当前 tab 里唯一，深链定位不会撞上别的 tab 的同名工具
    children:
      key === target.tab ? (
        <div id={CAPABILITY_SECTIONS[key]} data-tab-pane={key}>
          {content[key]()}
        </div>
      ) : null,
  }));

  return (
    <div>
      {header}
      <CapabilityOverview model={buildOverview(data)} mcp={mcp} onNavigate={goTo} />
      <Tabs activeKey={target.tab} items={items} destroyOnHidden onChange={(key) => isCapabilityTab(key) && selectTab(key)} />
      <ToolDrawer
        target={settings.open ? null : drawer}
        onClose={() => setDrawer(null)}
        onGoMcp={(tool) => {
          setDrawer(null);
          goTo('mcp', tool);
        }}
      />
      {settingsDrawer}
    </div>
  );
}
