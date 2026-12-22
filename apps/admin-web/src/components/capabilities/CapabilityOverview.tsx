/**
 * 能力页总览条（surface map，设计 cap-design.md §2）：左「前台 · 语音模型」、右「后台 · 任务模型」，中间「delegate_task →」连接
 * （delegate_task 关闭时断开态 + 「前台不会委派」）。每个数字和 chip 都可点：切到对应 tab 并定位（onNavigate 交给页面改地址）。
 * chips 只列最终会下发的前台工具：内建 / 热注册投影（虚线边）/ 前台直调（带「直调」角标）三种克制样式。窄屏（< 1100px）两栏上下堆叠。
 */
import { Tooltip } from 'antd';
import type { ReactNode } from 'react';
import { useMessages } from '../../i18n/messages';
import type { McpSummary } from './mcp';
import type { CapabilityTab } from './capabilityTabs';
import type { CapabilityOverviewModel, OverviewChip } from './capabilityModel';
import './capabilities.css';

export interface CapabilityOverviewProps {
  model: CapabilityOverviewModel;
  mcp: McpSummary;
  /** 切 tab（可带工具名：定位到该行）。 */
  onNavigate: (tab: CapabilityTab, tool?: string) => void;
}

function Num({ value, label, onClick, warn = false }: { value: ReactNode; label: string; onClick: () => void; warn?: boolean }) {
  return (
    <button type="button" className={warn ? 'cap-num cap-num-warn' : 'cap-num'} aria-label={label} onClick={onClick}>
      {value}
    </button>
  );
}

function Chip({ chip, onClick }: { chip: OverviewChip; onClick: () => void }) {
  const t = useMessages().capabilities.overview;
  return (
    <Tooltip title={t.chipSource[chip.source]}>
      <button type="button" className={`cap-chip cap-chip-${chip.source}`} data-chip={chip.name} data-source={chip.source} aria-label={t.goTo(chip.name)} onClick={onClick}>
        <code>{chip.name}</code>
        {chip.source === 'direct' && <span className="cap-chip-badge">{t.directBadge}</span>}
      </button>
    </Tooltip>
  );
}

export function CapabilityOverview({ model, mcp, onNavigate }: CapabilityOverviewProps) {
  const m = useMessages();
  const t = m.capabilities.overview;
  const tabs = m.capabilities.tabs;
  const { foreground, background, delegate } = model;
  const mcpReady = !mcp.isLoading && mcp.error == null;
  const delegateOff = delegate === 'off';
  return (
    <div className="cap-overview" data-role="overview">
      <section className="cap-surface" data-surface="foreground">
        <div className="cap-surface-head">
          <span className="cap-surface-title">{t.foregroundTitle}</span>
          <span className="cap-surface-sub">{t.foregroundSubtitle}</span>
        </div>
        <div className="cap-stats">
          <span className="cap-stat" data-stat="foreground-enabled">
            <Num value={t.enabledOf(foreground.enabled, foreground.total)} label={t.goTo(tabs.foreground)} onClick={() => onNavigate('foreground')} />
          </span>
        </div>
        <div className="cap-chips">
          {foreground.chips.length === 0 ? (
            <span className="cap-surface-sub">{t.noChips}</span>
          ) : (
            foreground.chips.map((chip) => <Chip key={`${chip.source}:${chip.name}`} chip={chip} onClick={() => onNavigate('foreground', chip.name)} />)
          )}
        </div>
      </section>

      <div className={delegateOff ? 'cap-link cap-link-off' : 'cap-link'} data-delegate={delegate} aria-live="polite">
        <Num value={<span className="cap-link-label">delegate_task →</span>} label={t.goTo('delegate_task')} onClick={() => onNavigate('foreground', 'delegate_task')} />
        <span className="cap-link-line" aria-hidden="true" />
        <span>{delegateOff ? t.delegateOff : t.delegateOn}</span>
      </div>

      <section className="cap-surface" data-surface="background">
        <div className="cap-surface-head">
          <span className="cap-surface-title">{t.backgroundTitle}</span>
          <span className="cap-surface-sub">{t.backgroundSubtitle}</span>
        </div>
        <div className="cap-stats">
          <span className="cap-stat" data-stat="builtin">
            {t.builtin}
            <Num value={`${background.builtinEnabled}/${background.builtinTotal}`} label={t.goTo(tabs.background)} onClick={() => onNavigate('background')} />
          </span>
          <span className="cap-stat" data-stat="mcp">
            {t.mcp}
            <Num value={mcpReady ? t.mcpTools(mcp.tools) : '—'} label={t.goTo(tabs.mcp)} onClick={() => onNavigate('mcp')} />
            {mcpReady && <span>{t.mcpServers(mcp.servers, mcp.connected)}</span>}
            {mcpReady && mcp.degraded > 0 && <Num value={t.mcpDegraded(mcp.degraded)} label={tabs.mcpDegraded(mcp.degraded)} warn onClick={() => onNavigate('mcp')} />}
          </span>
          <span className="cap-stat" data-stat="dynamic">
            {t.dynamic}
            <Num value={background.dynamic} label={t.goTo(tabs.dynamic)} onClick={() => onNavigate('dynamic')} />
          </span>
          <span className="cap-stat" data-stat="agents">
            {t.agents}
            <Num value={t.agentsAvailable(background.agentsAvailable)} label={t.goTo(tabs.agents)} onClick={() => onNavigate('agents')} />
          </span>
        </div>
      </section>
    </div>
  );
}
