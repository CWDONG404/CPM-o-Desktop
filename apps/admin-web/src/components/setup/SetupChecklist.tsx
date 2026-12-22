/**
 * 就绪清单（设置弹窗模型组顶部 / 引导收尾页共用；开始页不再放清单卡，只出一行必需项提示，见 setupModel.blockingSetupRows）：
 * 只列最影响体验的几项（语音模型 / 任务模型 / 语音转写 / Embedding / 唤醒词 / 子智能体），
 * 每行 = 状态灯 + 标题 + 为什么重要 + 体检说明 + 处置按钮（跳设置页深链，落到具体字段）；
 * 「语音转写」行没就绪时另有一键动作（AsrQuickEnable：开启 / 改用本机转写、下载 / 重试、自动下载的行内进度）。
 *
 * - variant='card'：带头部（N/M 项就绪、「运行引导」、收起/展开）；plain：只出行列表（嵌进别的卡片）。
 * - 全部必需项就绪且没有待处理项时，card 形态默认收成一行（用户也可手动收起/展开，记在 localStorage）。
 * - 给了 onExpand：卡片固定收成一行摘要，「展开」交给调用方（设置「模型与端点」顶部：打开就绪中心，X1），不再就地展开。
 * 颜色全部走 theme/tokens；容器类名 cpm-setup-* 供外观档挂样式。文案走 useMessages()（行标题 / 说明已在 summary 里按语言算好）。
 * 「必需」Tag 用 antd 预置 red（= 未就绪告警，明暗算法自动取色）：别换回 volcano——它的字色与陶土强调色几乎同色，别的配色下像漏了陶土。
 */
import { useState, type ReactNode } from 'react';
import { CheckCircleFilled, CloseCircleFilled, ExclamationCircleFilled, MinusCircleOutlined, QuestionCircleOutlined, RightOutlined } from '@ant-design/icons';
import { Button, Tag, Tooltip, Typography } from 'antd';
import { useNavigate } from 'react-router-dom';
import { useMessages } from '../../i18n/messages';
import { ACCENT, BG_CONTAINER, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, STATUS_OK, STATUS_WARNING, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import type { AgentCliStatus } from '../../types/api';
import { AsrQuickEnable } from './AsrQuickEnable';
import { describeSetupSummary, setupStateLabel, type SetupRow, type SetupRowState, type SetupSummary } from './setupModel';

const COLLAPSED_KEY = 'cpm-setup-checklist.collapsed';

/** 状态灯图标与颜色（与语言无关；状态词见 setupStateLabel）。 */
const STATE_ICON: Record<SetupRowState, { icon: ReactNode; color: string }> = {
  ok: { icon: <CheckCircleFilled />, color: STATUS_OK },
  off: { icon: <MinusCircleOutlined />, color: TEXT_SECONDARY },
  warn: { icon: <ExclamationCircleFilled />, color: STATUS_WARNING },
  fail: { icon: <CloseCircleFilled />, color: STATUS_CRITICAL },
  unknown: { icon: <QuestionCircleOutlined />, color: TEXT_SECONDARY },
};

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeCollapsed(value: boolean): void {
  try {
    if (value) window.localStorage.setItem(COLLAPSED_KEY, '1');
    else window.localStorage.removeItem(COLLAPSED_KEY);
  } catch {
    // 隐私模式等写不进 localStorage：只影响记忆收起态
  }
}

export function SetupRowView({ row, dense = false, onNavigate }: { row: SetupRow; dense?: boolean; onNavigate: (href: string) => void }) {
  const m = useMessages();
  const meta = STATE_ICON[row.state];
  const stateText = setupStateLabel(row.state, m);
  return (
    <div
      className="cpm-setup-row"
      data-state={row.state}
      data-key={row.key}
      role="button"
      tabIndex={0}
      onClick={() => onNavigate(row.href)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') onNavigate(row.href);
      }}
      style={{ display: 'grid', gridTemplateColumns: '18px 1fr auto', gap: dense ? 10 : 12, alignItems: 'center', padding: dense ? '7px 0' : '10px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, cursor: 'pointer', textAlign: 'left' }}
    >
      <span aria-label={stateText} style={{ color: meta.color, fontSize: 16, lineHeight: 1, display: 'inline-flex' }}>{meta.icon}</span>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: dense ? 12.5 : 13, fontWeight: 500, color: TEXT_PRIMARY }}>
          <span>{row.title}</span>
          {row.required && row.state !== 'ok' && <Tag color="red" style={{ margin: 0, lineHeight: '16px', fontSize: 10.5 }}>{m.common.required}</Tag>}
          {!row.required && row.state === 'off' && <Tag style={{ margin: 0, lineHeight: '16px', fontSize: 10.5 }}>{m.common.optional}</Tag>}
          <span style={{ fontSize: 11, color: meta.color, fontFamily: FONT_UTILITY }}>{stateText}</span>
        </div>
        <div style={{ fontSize: dense ? 11.5 : 12, color: TEXT_SECONDARY, lineHeight: 1.5 }}>{row.why}</div>
        {!dense && row.agents !== undefined && row.agents.length > 0 && <AgentChips agents={row.agents} />}
        {row.key === 'asr' && row.state !== 'ok' && row.state !== 'unknown' && <AsrQuickEnable rowState={row.state} />}
        {!dense && (
          <Tooltip title={row.detail} placement="bottomLeft">
            <div style={{ fontSize: 11, color: TEXT_SECONDARY, opacity: 0.85, fontFamily: FONT_UTILITY, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', marginTop: 2 }}>{row.detail}</div>
          </Tooltip>
        )}
      </div>
      <Button
        size="small"
        type={row.state === 'fail' ? 'primary' : 'default'}
        onClick={(event) => {
          event.stopPropagation();
          onNavigate(row.href);
        }}
      >
        {row.actionLabel} <RightOutlined style={{ fontSize: 10 }} />
      </Button>
    </div>
  );
}

/** 版本串里取版本号（「2.1.281 (Claude Code)」→ 2.1.281）。 */
export function shortAgentVersion(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  return /\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.]+)?/.exec(version)?.[0] ?? version.slice(0, 24);
}

/**
 * executor 行下方：各子智能体 CLI 一枚小胶囊（✓/✗ 档位名 版本 · 实际模式 / 未启用），悬停看详情。
 * 走 ACP 适配器的 claude / codex：版本是钉死的适配器版本，没缓存时追加「适配器未缓存」并标成待处理色。
 * 设置 › 模型 › 「更多模型能力」的子智能体行也复用它（故导出）。
 */
export function AgentChips({ agents }: { agents: AgentCliStatus[] }) {
  const m = useMessages();
  const t = m.settings.agents;
  return (
    <div className="cpm-setup-agents" style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
      {agents.map((agent) => {
        const version = agent.found ? (agent.adapter?.version ?? shortAgentVersion(agent.version)) : undefined;
        const cold = agent.found && agent.adapter !== undefined && !agent.adapter.cached;
        const tip = agent.found
          ? `${agent.label}${agent.version !== undefined ? ` · ${agent.version}` : ''} · ${agent.modeSummary}${cold ? ` · ${agent.installHint}` : ''}`
          : `${agent.label} · ${t.notInstalled}${agent.installHint !== '' ? ` · ${agent.installHint}` : ''}`;
        return (
          <Tooltip key={agent.name} title={tip}>
            <span
              data-agent={agent.name}
              data-found={agent.found ? '1' : '0'}
              {...(agent.adapter !== undefined ? { 'data-adapter-cached': agent.adapter.cached ? '1' : '0' } : {})}
              style={{
                fontSize: 10.5,
                lineHeight: '16px',
                fontFamily: FONT_UTILITY,
                padding: '0 6px',
                borderRadius: 999,
                border: `1px solid ${BORDER_SUBTLE}`,
                color: agent.found && agent.enabled ? (cold ? STATUS_WARNING : STATUS_OK) : TEXT_SECONDARY,
                opacity: agent.enabled ? 1 : 0.75,
                whiteSpace: 'nowrap',
              }}
            >
              {agent.found ? '✓' : '✗'} {agent.name}
              {version !== undefined ? ` ${version}` : ''} · {agent.enabled ? t.modes[agent.mode] : agent.found ? t.off : t.notInstalled}
              {cold ? ` · ${t.adapterNotCached}` : ''}
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
}

export interface SetupChecklistProps {
  summary: SetupSummary;
  variant?: 'card' | 'plain';
  /** 头部「运行引导」按钮（缺省不出）。 */
  onRunGuide?: () => void;
  /** 头部标题（card 形态；缺省用当前语言的「就绪清单」）。 */
  title?: string;
  /** card 形态：允许收起（默认允许；全部就绪时默认收成一行）。 */
  collapsible?: boolean;
  /** 没有手动记忆时的默认收起态（缺省：全部就绪才收起）；设置弹窗里传 true 让清单先收成一行。 */
  defaultCollapsed?: boolean;
  /** 行密度。 */
  dense?: boolean;
  /** 头部右侧追加动作。 */
  extra?: ReactNode;
  /** 由调用方接管「展开」（如打开就绪中心）：给了就固定收成一行摘要，点「展开」调它。 */
  onExpand?: () => void;
}

export function SetupChecklist({ summary, variant = 'card', onRunGuide, title, collapsible = true, dense = false, extra, defaultCollapsed, onExpand }: SetupChecklistProps) {
  const m = useMessages();
  const navigate = useNavigate();
  const [manual, setManual] = useState<boolean | null>(() => (readCollapsed() ? true : null));
  const calm = summary.loaded && summary.readyToStart && summary.attention.length === 0;
  const external = onExpand !== undefined;
  // 外部接管展开 → 固定一行；否则手动记忆优先，没记忆时：全部就绪自动收起，有事要处理自动展开
  const collapsed = variant === 'card' && (external || (collapsible && (manual ?? defaultCollapsed ?? calm)));
  const toggle = (): void => {
    if (onExpand !== undefined) {
      onExpand();
      return;
    }
    const next = !collapsed;
    setManual(next);
    writeCollapsed(next);
  };
  const go = (href: string): void => {
    void navigate(href);
  };

  const rows = summary.rows.map((row) => <SetupRowView key={row.key} row={row} dense={dense} onNavigate={go} />);

  if (variant === 'plain') return <div className="cpm-setup-checklist" data-variant="plain">{rows}</div>;

  return (
    <div className="cpm-setup-checklist cpm-card" data-variant="card" data-collapsed={collapsed ? '1' : '0'} style={{ background: BG_CONTAINER, border: `1px solid ${BORDER_SUBTLE}`, borderRadius: 14, padding: '12px 16px', textAlign: 'left' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 13, fontWeight: 600 }}>{title ?? m.setup.checklist.title}</span>
        <span style={{ fontSize: 11, fontFamily: FONT_UTILITY, color: calm ? STATUS_OK : TEXT_SECONDARY }}>
          {summary.loaded ? m.setup.checklist.readyCount(summary.okCount, summary.total) : m.common.checking}
        </span>
        {collapsed && (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            · {describeSetupSummary(summary, m.setup)}
          </Typography.Text>
        )}
        <span style={{ flex: 1 }} />
        {extra}
        {onRunGuide !== undefined && (
          <Button size="small" onClick={onRunGuide} style={{ color: ACCENT }}>
            {m.setup.checklist.runGuide}
          </Button>
        )}
        {(collapsible || external) && (
          <a role="button" tabIndex={0} onClick={toggle} onKeyDown={(event) => (event.key === 'Enter' || event.key === ' ') && toggle()} style={{ fontSize: 12, color: TEXT_SECONDARY }}>
            {collapsed ? m.setup.checklist.expand : m.setup.checklist.collapse}
          </a>
        )}
      </div>
      {!collapsed && <div style={{ marginTop: 8 }}>{rows}</div>}
    </div>
  );
}
