/**
 * 一轮里 agent 的过程（像 Orca 那样逐条展示，而不是一个框里一直转圈）：
 * agent 说的话、思考（默认收起一行）、工具调用（图标 + 动作 + 命令 / 文件 + 状态，点开看完整命令和输出）、计划清单；
 * 连续多个工具调用折成一组。数据来自 GET /coding/sessions/:id/turns/:turnId/timeline（运行日志还原）；
 * 正在跑的那一轮每 1.5 秒拉一次（后端增量解析），条数变了回调 onGrow（抽屉据此贴底滚动）。
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  BulbOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  CodeOutlined,
  DownOutlined,
  EditOutlined,
  FileTextOutlined,
  GlobalOutlined,
  LoadingOutlined,
  QuestionCircleOutlined,
  RightOutlined,
  SearchOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import type { CodingTimelineItem, CodingToolKind } from '@cpmo/protocol';
import { codingTimelineKey, fetchTurnTimeline } from '../../api/coding';
import { useMessages } from '../../i18n/messages';
import { MarkdownText } from '../MarkdownText';
import { timelineNodes, toolCounts, toolTarget, withoutSpokenMarker, type ThoughtItem, type ToolItem } from './timelineView';

const LIVE_POLL_MS = 1_500;

const TOOL_ICON: Record<CodingToolKind, ReactNode> = {
  execute: <CodeOutlined />,
  edit: <EditOutlined />,
  read: <FileTextOutlined />,
  search: <SearchOutlined />,
  fetch: <GlobalOutlined />,
  think: <BulbOutlined />,
  ask: <QuestionCircleOutlined />,
  other: <ToolOutlined />,
};

type Words = ReturnType<typeof useMessages>['coding']['timeline'];

export interface TurnTimelineProps {
  sessionId: string;
  turnId: string;
  /** 正在跑：轮询、最后一组展开、不去掉末尾正文。 */
  live: boolean;
  /** 已结束轮次的结束时间：刚结束（2 分钟内）的总是重新拉一次，拿到收尾的条目。 */
  endedAt?: number;
  onGrow?(): void;
  /** 读到了：时间线里有没有 agent 的正文（有 = 最终回答已经在时间线里，外面的结果区可以不再重复）。 */
  onLoaded?(hasMessage: boolean): void;
}

const FRESH_MS = 120_000;

export function TurnTimeline({ sessionId, turnId, live, endedAt, onGrow, onLoaded }: TurnTimelineProps) {
  const words = useMessages().coding.timeline;
  const query = useQuery({
    queryKey: codingTimelineKey(sessionId, turnId),
    queryFn: () => fetchTurnTimeline(sessionId, turnId),
    refetchInterval: live ? LIVE_POLL_MS : false,
    // 跑着 / 刚跑完的总是取新的；早就结束的缓存一会儿
    staleTime: live || (endedAt !== undefined && Date.now() - endedAt < FRESH_MS) ? 0 : 60_000,
    retry: false,
  });
  const items = query.data?.items;
  const count = items?.length ?? 0;
  const hasMessage = items?.some((item) => item.kind === 'message') === true;
  useEffect(() => {
    if (count > 0) onGrow?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [count]);
  useEffect(() => {
    if (items !== undefined) onLoaded?.(hasMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items !== undefined, hasMessage]);
  if (query.isPending) return live ? null : <div className="cpm-tl-empty">{words.loading}</div>;
  if (items === undefined || items.length === 0) return live ? null : <div className="cpm-tl-empty">{words.empty}</div>;
  // 最终回答也留在时间线里（展开过程时外面的结果区让位，跟 Orca 一样从头读到尾）
  const nodes = timelineNodes(items, { live, dropTrailingMessage: false });
  return (
    <div className="cpm-tl">
      {query.data?.truncated === true && <div className="cpm-tl-empty">{words.truncated}</div>}
      {nodes.map((node) =>
        node.kind === 'group' ? (
          <ToolGroup key={node.id} items={node.items} tools={node.tools} defaultOpen={node.open} words={words} />
        ) : (
          <TimelineRow key={node.item.id} item={node.item} words={words} />
        ),
      )}
    </div>
  );
}

function TimelineRow({ item, words }: { item: CodingTimelineItem; words: Words }) {
  switch (item.kind) {
    case 'message': {
      const text = withoutSpokenMarker(item.text);
      return text.trim() === '' ? null : (
        <div className="cpm-tl-message">
          <MarkdownText text={text} />
        </div>
      );
    }
    case 'thought':
      return <ThoughtRow text={item.text} words={words} />;
    case 'tool':
      return <ToolRow tool={item} words={words} />;
    case 'plan':
      return (
        <div className="cpm-tl-plan">
          <div className="cpm-tl-plan-title">{words.plan}</div>
          {item.entries.map((entry, index) => (
            <div key={index} className={`cpm-tl-plan-entry is-${entry.status}`}>
              {entry.status === 'completed' ? <CheckCircleFilled /> : entry.status === 'in_progress' ? <LoadingOutlined /> : <ClockCircleOutlined />}
              <span>{entry.text}</span>
            </div>
          ))}
        </div>
      );
    case 'round':
      return <div className="cpm-tl-round">{words.round}</div>;
  }
}

function ThoughtRow({ text, words }: { text: string; words: Words }) {
  const [open, setOpen] = useState(false);
  const preview = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
  return (
    <div className={`cpm-tl-thought${open ? ' is-open' : ''}`}>
      <button type="button" className="cpm-tl-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="cpm-tl-icon">
          <BulbOutlined />
        </span>
        <span className="cpm-tl-verb">{words.thinking}</span>
        {!open && <span className="cpm-tl-target is-dim">{preview}</span>}
      </button>
      {open && <div className="cpm-tl-thought-body">{text.trim()}</div>}
    </div>
  );
}

function ToolStatus({ tool, words }: { tool: ToolItem; words: Words }) {
  if (tool.status === 'running') return <LoadingOutlined className="cpm-tl-status is-running" />;
  if (tool.status === 'pending') return <ClockCircleOutlined className="cpm-tl-status is-pending" title={words.pending} />;
  if (tool.status === 'failed')
    return (
      <span className="cpm-tl-status is-failed">
        <CloseCircleFilled />
        {tool.exitCode !== undefined && tool.exitCode !== 0 ? ` ${words.exit(tool.exitCode)}` : ''}
      </span>
    );
  return null;
}

function ToolRow({ tool, words }: { tool: ToolItem; words: Words }) {
  const [open, setOpen] = useState(false);
  const target = toolTarget(tool);
  const hasDetail = (tool.output !== undefined && tool.output.trim() !== '') || target.full !== target.text || tool.toolKind === 'execute';
  return (
    <div className={`cpm-tl-tool${open ? ' is-open' : ''}`} data-status={tool.status}>
      <button type="button" className="cpm-tl-line" onClick={() => hasDetail && setOpen(!open)} aria-expanded={open} title={target.full}>
        <span className="cpm-tl-icon">{TOOL_ICON[tool.toolKind]}</span>
        <span className="cpm-tl-verb">{tool.toolKind === 'other' ? tool.tool : words.verb[tool.toolKind]}</span>
        <span className={`cpm-tl-target${tool.toolKind === 'execute' || tool.toolKind === 'edit' || tool.toolKind === 'read' ? ' is-mono' : ''}`}>{target.text}</span>
        {tool.diff !== undefined && (
          <span className="cpm-tl-diff">
            <b className="is-add">+{tool.diff.added}</b> <b className="is-del">−{tool.diff.removed}</b>
          </span>
        )}
        <ToolStatus tool={tool} words={words} />
      </button>
      {open && (
        <div className="cpm-tl-detail">
          {tool.toolKind === 'execute' ? <pre className="is-command">{target.full}</pre> : target.full !== target.text && <pre>{target.full}</pre>}
          {tool.output !== undefined && tool.output.trim() !== '' ? <pre className="is-output">{tool.output.replace(/\s+$/, '')}</pre> : tool.status === 'done' && tool.toolKind === 'execute' && <div className="cpm-tl-empty">{words.noOutput}</div>}
        </div>
      )}
    </div>
  );
}

function ToolGroup({ items, tools, defaultOpen, words }: { items: Array<ToolItem | ThoughtItem>; tools: ToolItem[]; defaultOpen: boolean; words: Words }) {
  const [open, setOpen] = useState(defaultOpen);
  // 组里开始有在跑 / 失败的：自动展开（之后用户自己收起就不再管）
  useEffect(() => {
    if (defaultOpen) setOpen(true);
  }, [defaultOpen]);
  const failed = tools.filter((tool) => tool.status === 'failed').length;
  const running = tools.some((tool) => tool.status === 'running' || tool.status === 'pending');
  const summary = toolCounts(tools)
    .map(([kind, count]) => words.count[kind](count))
    .join(' · ');
  return (
    <div className={`cpm-tl-group${open ? ' is-open' : ''}`}>
      <button type="button" className="cpm-tl-line" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="cpm-tl-icon">{open ? <DownOutlined /> : <RightOutlined />}</span>
        <span className="cpm-tl-verb">{words.group(tools.length)}</span>
        <span className="cpm-tl-target is-dim">{summary}</span>
        {running && <LoadingOutlined className="cpm-tl-status is-running" />}
        {failed > 0 && (
          <span className="cpm-tl-status is-failed">
            <CloseCircleFilled /> {words.failedCount(failed)}
          </span>
        )}
      </button>
      {open && (
        <div className="cpm-tl-group-body">
          {items.map((item) => (item.kind === 'tool' ? <ToolRow key={item.id} tool={item} words={words} /> : <ThoughtRow key={item.id} text={item.text} words={words} />))}
        </div>
      )}
    </div>
  );
}
