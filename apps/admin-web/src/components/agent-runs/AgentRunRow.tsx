/**
 * 子智能体运行的一行（任务卡子行 / 任务详情区块共用；数据 = @cpmo/protocol AgentRunSummary）：
 * - card：对话页任务卡展开态里、步骤时间线之后的「↳ ◉ Claude Code 子智能体 · 第 3 轮委派 · 运行中 2 分钟 · 正在 Edit docs/index.md
 *   · 12 次工具调用 [›]」；紫色状态点（子智能体 tone，运行中带光环）；可展开最近 5 条进度（按需 GET /agent-runner/runs/:id，
 *   运行中每 3s 刷新）；排队中「排队：前面 N 个」、等待中「等你批准：…」见 agentRunText.agentRunDetailText。
 * - panel：任务详情页右栏「[运行中] Claude Code  2 分钟  正在 Edit docs/index.md  12 次工具调用 ›」，整行可点（onOpen）。
 * 旧行 / 另一实例 / sub-agent 插件的运行没有 origin / stats / taskRequest：全部字段可选，缺了就不说那一段。
 */
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, Tooltip } from 'antd';
import { DownOutlined, RightOutlined, UpOutlined } from '@ant-design/icons';
import type { AgentRunSummary } from '@cpmo/protocol';
import { fetchAgentRun } from '../../api/admin';
import { formatDurationShort } from '../../api/sessions';
import { intlTag, useLocale } from '../../i18n/locale';
import { useMessages } from '../../i18n/messages';
import { BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';
import { AgentRunStatusTag } from './AgentRunStatusTag';
import { agentRunDelegationText, agentRunDetailText, agentRunDisplayName, agentRunDurationMs, agentRunStateText, agentRunToolsText, isAgentRunLive } from './agentRunText';

/** 子智能体紫（与 TaskEventView 的 agent tone 同色；Okabe-Ito 子集，避开状态色相）。 */
export const AGENT_RUN_COLOR = '#6b4fa0';
const AGENT_RUN_HALO = 'rgba(107, 79, 160, 0.22)';
/** 子行展开后显示的最近进度条数。 */
export const AGENT_RUN_TIMELINE_ROWS = 5;
const TIMELINE_POLL_MS = 3_000;

export interface AgentRunRowProps {
  run: AgentRunSummary;
  variant?: 'card' | 'panel';
  /** 当前时刻（运行中的用时按它现算；缺省取 Date.now()）。 */
  now?: number;
  /** 点「›」/ 整行：跳任务详情 #agent-runs 或打开抽屉。 */
  onOpen?: () => void;
}

function isFailedStatus(status: AgentRunSummary['status']): boolean {
  return status === 'failed' || status === 'timeout';
}

export function AgentRunRow({ run, variant = 'card', now, onOpen }: AgentRunRowProps) {
  const words = useMessages().chat.agentRuns;
  const locale = useLocale();
  const [expanded, setExpanded] = useState(false);
  const live = isAgentRunLive(run.status);
  const durationMs = agentRunDurationMs(run, now ?? Date.now());
  const duration = durationMs !== undefined ? formatDurationShort(durationMs) : undefined;
  const name = agentRunDisplayName(run);
  const detail = agentRunDetailText(run, words);
  const tools = agentRunToolsText(run, words);
  const failed = isFailedStatus(run.status);
  // 展开才拉详情（时间线不进 progress 帧）；运行中每 3s 刷新
  const detailQuery = useQuery({
    queryKey: ['agentRun', run.runId],
    queryFn: () => fetchAgentRun(run.runId),
    enabled: expanded,
    retry: false,
    refetchInterval: expanded && live ? TIMELINE_POLL_MS : false,
  });
  const timeline = (detailQuery.data?.run.timeline ?? []).slice(-AGENT_RUN_TIMELINE_ROWS);

  if (variant === 'panel') {
    return (
      <div
        className="cpm-agent-run-row"
        data-run-id={run.runId}
        data-status={run.status}
        role={onOpen !== undefined ? 'button' : undefined}
        tabIndex={onOpen !== undefined ? 0 : undefined}
        onClick={onOpen}
        onKeyDown={(event) => {
          if (event.key === 'Enter') onOpen?.();
        }}
        style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0', borderTop: `1px solid ${BORDER_SUBTLE}`, cursor: onOpen !== undefined ? 'pointer' : 'default', fontSize: 12.5 }}
      >
        <AgentRunStatusTag status={run.status} />
        <span style={{ fontWeight: 500, flex: 'none' }} title={run.profile}>
          {name}
        </span>
        {duration !== undefined && <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>{duration}</span>}
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: failed ? STATUS_CRITICAL : TEXT_SECONDARY }} title={detail}>
          {detail ?? agentRunDelegationText(run, words) ?? ''}
        </span>
        {tools !== undefined && <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>{tools}</span>}
        {run.otherInstance === true && <span style={{ fontSize: 11, color: TEXT_SECONDARY, flex: 'none' }}>{words.otherInstance}</span>}
        {onOpen !== undefined && <RightOutlined style={{ color: TEXT_SECONDARY, fontSize: 11, flex: 'none' }} />}
      </div>
    );
  }

  const parts = [words.row(name), agentRunDelegationText(run, words), agentRunStateText(run, words, duration), detail, tools].filter(
    (part): part is string => part !== undefined && part !== '',
  );
  return (
    <li className="cpm-agent-run-row" data-run-id={run.runId} data-status={run.status} style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 12.5, color: TEXT_SECONDARY, lineHeight: '20px' }}>
      <div style={{ display: 'flex', gap: 6, alignItems: 'flex-start', minWidth: 0 }}>
        <span aria-hidden style={{ fontFamily: FONT_UTILITY, fontSize: 11, flex: 'none', width: 8, textAlign: 'center' }}>
          ↳
        </span>
        <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', marginTop: 6, flex: 'none', background: AGENT_RUN_COLOR, boxShadow: run.status === 'running' ? `0 0 0 3px ${AGENT_RUN_HALO}` : undefined }} />
        <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: failed ? STATUS_CRITICAL : undefined }} title={parts.join(' · ')}>
          <b style={{ color: TEXT_PRIMARY, fontWeight: 500 }}>{parts[0]}</b>
          {parts.slice(1).map((part, index) => (
            <span key={index}> · {part}</span>
          ))}
        </span>
        <Tooltip title={expanded ? words.collapse : words.expand}>
          <Button
            size="small"
            type="text"
            aria-label={expanded ? words.collapse : words.expand}
            aria-expanded={expanded}
            icon={expanded ? <UpOutlined style={{ fontSize: 10 }} /> : <DownOutlined style={{ fontSize: 10 }} />}
            onClick={() => setExpanded((value) => !value)}
            style={{ padding: '0 4px', color: TEXT_SECONDARY, flex: 'none', height: 20 }}
          />
        </Tooltip>
        {onOpen !== undefined && (
          <Tooltip title={words.open}>
            <Button size="small" type="text" aria-label={words.open} icon={<RightOutlined style={{ fontSize: 10 }} />} onClick={onOpen} style={{ padding: '0 4px', color: TEXT_SECONDARY, flex: 'none', height: 20 }} />
          </Tooltip>
        )}
      </div>
      {expanded && (
        <ul style={{ listStyle: 'none', margin: 0, padding: '0 0 0 22px', display: 'flex', flexDirection: 'column', gap: 1, fontSize: 12 }}>
          {timeline.length === 0 ? (
            <li style={{ color: TEXT_SECONDARY }}>{detailQuery.isLoading ? '…' : words.noProgress}</li>
          ) : (
            timeline.map((note, index) => (
              <li key={`${note.at}-${index}`} style={{ display: 'flex', gap: 6, minWidth: 0 }}>
                <span aria-hidden style={{ flex: 'none' }}>
                  {index === timeline.length - 1 ? '└' : '├'}
                </span>
                <span style={{ fontFamily: FONT_UTILITY, fontSize: 11, flex: 'none' }}>{new Date(note.at).toLocaleTimeString(intlTag(locale), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span>
                <span style={{ minWidth: 0, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={note.text}>
                  {note.text}
                </span>
              </li>
            ))
          )}
        </ul>
      )}
    </li>
  );
}
