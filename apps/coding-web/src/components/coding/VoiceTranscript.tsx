/**
 * 语音球下方的你 ↔ MiniCPM-o 5.5 转写；委派发生处插一枚芯片「→ Claude Code · harness ↗」，点了打开对应 agent 会话
 * （后台任务 id → agent 会话：store/coding.taskSessions；还没对上时退回任务详情页）。
 */
import { useEffect, useMemo, useRef } from 'react';
import {
  ArrowRightOutlined,
  CalculatorOutlined,
  CameraOutlined,
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseCircleFilled,
  EnvironmentOutlined,
  ExportOutlined,
  HistoryOutlined,
  LinkOutlined,
  LoadingOutlined,
  SearchOutlined,
  StopOutlined,
  ToolOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import type { DelegationUpdateMessage, ForegroundToolMessage } from '@cpmo/protocol';
import type { TranscriptEntry } from '../../store/interactionSession';
import { useMessages } from '../../i18n/messages';
import { codingSessionPath, useCoding } from '../../store/coding';
import { foregroundToolSubject } from '../../store/foregroundTools';
import { TEXT_SECONDARY, TEXT_TERTIARY } from '../../theme/tokens';
import { AI_CONTENT_LABEL, contentLabellingEnabled } from '../compliance/contentLabel';
import { CODING_STATUS_COLOR, sessionWhere } from './codingText';
import { AgentMark } from './AgentMark';

type Item =
  | { kind: 'line'; ts: number; entry: TranscriptEntry }
  | { kind: 'delegation'; ts: number; taskId: string }
  | { kind: 'tool'; ts: number; tool: ForegroundToolMessage };

/** 每个委派（非查询）的首帧时刻 → 芯片插在那儿。 */
export function delegationPoints(events: readonly DelegationUpdateMessage[]): Array<{ taskId: string; ts: number }> {
  const first = new Map<string, number>();
  for (const event of events) {
    if (event.isQuery === true) continue;
    const seen = first.get(event.delegationId);
    if (seen === undefined || event.ts < seen) first.set(event.delegationId, event.ts);
  }
  return [...first].map(([taskId, ts]) => ({ taskId, ts }));
}

function DelegationChip({ taskId }: { taskId: string }) {
  const words = useMessages().coding;
  const navigate = useNavigate();
  const sessionId = useCoding((state) => state.taskSessions[taskId]);
  const session = useCoding((state) => (sessionId !== undefined ? state.sessions.find((item) => item.id === sessionId) : undefined));
  const label = session !== undefined ? words.voice.delegatedTo(session.profileLabel, sessionWhere(session, words.sidebar)) : words.voice.delegated;
  const open = (): void => void navigate(sessionId !== undefined ? codingSessionPath(sessionId) : `/tasks/${encodeURIComponent(taskId)}`);
  return (
    <div className="cpm-voice-line is-delegation">
      <button type="button" className="cpm-coding-chip" onClick={open} title={sessionId !== undefined ? words.voice.openSession : words.voice.openTask}>
        {session !== undefined ? (
          <AgentMark profile={session.profile} label={session.profileLabel} size={20} statusColor={CODING_STATUS_COLOR[session.status]} pulse={session.status === 'working' || session.status === 'needs_you'} />
        ) : (
          <ArrowRightOutlined aria-hidden style={{ marginLeft: 6 }} />
        )}
        <span className="cpm-coding-chip-label">{label}</span>
        <ExportOutlined aria-hidden style={{ fontSize: 11, opacity: 0.7 }} />
      </button>
    </div>
  );
}

const TOOL_ICONS: Record<string, JSX.Element> = {
  web_search: <SearchOutlined />,
  calculate: <CalculatorOutlined />,
  get_current_time: <ClockCircleOutlined />,
  get_client_location: <EnvironmentOutlined />,
  open_url: <LinkOutlined />,
  retrieve_memory: <HistoryOutlined />,
  take_photo: <CameraOutlined />,
};

/** 界面上的状态：补救成功（recovered）照「完成」显示，不单独提示（用户 2026-12-08：「不用显示已补救」）。 */
type ShownToolStatus = Exclude<ForegroundToolMessage['status'], 'recovered'>;

const TOOL_STATUS_ICONS: Record<ShownToolStatus, JSX.Element> = {
  running: <LoadingOutlined />,
  done: <CheckCircleFilled />,
  failed: <CloseCircleFilled />,
  aborted: <StopOutlined />,
};

/** MiniCPM-o 5.5 自己调的前台工具：一行「🔍 联网搜索 · 北京天气 · 完成」，点开看参数 / 结果 / 原因。 */
function ToolLine({ tool }: { tool: ForegroundToolMessage }) {
  const words = useMessages().coding.voice.tool;
  const subject = foregroundToolSubject(tool);
  const status: ShownToolStatus = tool.status === 'recovered' ? 'done' : tool.status;
  const hint = status === 'aborted' ? words.abortedHint : undefined;
  const details: Array<[string, string]> = [
    ...(tool.args !== undefined ? [[words.args, tool.args] as [string, string]] : []),
    ...(tool.result !== undefined ? [[words.result, tool.result] as [string, string]] : []),
    ...(tool.reason !== undefined && status !== 'done' ? [[words.reason, hint !== undefined ? `${hint}（${tool.reason}）` : tool.reason] as [string, string]] : []),
  ];
  const summary = (
    <>
      <span className="cpm-voice-tool-icon" aria-hidden>
        {TOOL_ICONS[tool.name] ?? <ToolOutlined />}
      </span>
      <span className="cpm-voice-tool-name">{words.names[tool.name] ?? tool.name}</span>
      {subject !== undefined && <span className="cpm-voice-tool-subject">{subject}</span>}
      <span className={`cpm-voice-tool-status is-${status}`}>
        {TOOL_STATUS_ICONS[status]} {words.status[status]}
      </span>
    </>
  );
  return (
    <div className="cpm-voice-line is-tool">
      {details.length > 0 ? (
        <details className="cpm-voice-tool">
          <summary>{summary}</summary>
          <dl className="cpm-voice-tool-details">
            {details.map(([label, text]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{text}</dd>
              </div>
            ))}
          </dl>
        </details>
      ) : (
        <div className="cpm-voice-tool">
          <div className="cpm-voice-tool-summary">{summary}</div>
        </div>
      )}
    </div>
  );
}

/** 接续链里更早的几通（从早到晚，显示在最上面、淡一些）。 */
export interface EarlierCall {
  key: string;
  lead?: string;
  transcript: readonly TranscriptEntry[];
}

export interface VoiceTranscriptProps {
  transcript: readonly TranscriptEntry[];
  delegationEvents: readonly DelegationUpdateMessage[];
  /** MiniCPM-o 5.5 自己调的前台工具（foreground.tool；没有就不出行）。 */
  toolEvents?: readonly ForegroundToolMessage[];
  lead?: string;
  emptyText: string;
  earlier?: readonly EarlierCall[];
}

function Line({ entry, you, assistant }: { entry: TranscriptEntry; you: string; assistant: string }) {
  return (
    <div className={`cpm-voice-line is-${entry.role}${entry.partial === true ? ' is-partial' : ''}`}>
      <span className="cpm-voice-speaker" style={{ color: TEXT_SECONDARY }}>
        {/* AI 身份标签：只在承担境内发行合规义务的发行版出（判断读发行口径），其余发行版只剩说话人名 */}
        {entry.role === 'user' ? you : contentLabellingEnabled() ? `${assistant} · ${AI_CONTENT_LABEL}` : assistant}
      </span>
      <span className="cpm-voice-text">{entry.text}</span>
    </div>
  );
}

const NO_TOOLS: readonly ForegroundToolMessage[] = [];

export function VoiceTranscript({ transcript, delegationEvents, toolEvents = NO_TOOLS, lead, emptyText, earlier = [] }: VoiceTranscriptProps) {
  const words = useMessages().coding.voice;
  const scrollRef = useRef<HTMLDivElement>(null);
  const stuckRef = useRef(true);
  const items = useMemo<Item[]>(() => {
    const lines: Item[] = transcript.filter((entry) => entry.text.trim() !== '').map((entry) => ({ kind: 'line', ts: entry.ts, entry }));
    const chips: Item[] = delegationPoints(delegationEvents).map((point) => ({ kind: 'delegation', ts: point.ts, taskId: point.taskId }));
    const tools: Item[] = toolEvents.map((tool) => ({ kind: 'tool', ts: tool.ts, tool }));
    return [...lines, ...chips, ...tools].sort((a, b) => a.ts - b.ts);
  }, [transcript, delegationEvents, toolEvents]);
  const last = transcript[transcript.length - 1];

  useEffect(() => {
    const element = scrollRef.current;
    if (element !== null && stuckRef.current) element.scrollTop = element.scrollHeight;
  }, [items.length, last?.text, earlier.length]);

  return (
    <div
      ref={scrollRef}
      className="cpm-voice-transcript cpm-activity-fill"
      onScroll={(event) => {
        const element = event.currentTarget;
        stuckRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }}
    >
      {earlier.map((call) => (
        <div key={`e-${call.key}`} className="cpm-voice-earlier">
          {call.lead !== undefined && <div className="cpm-voice-lead">{call.lead}</div>}
          {call.transcript
            .filter((entry) => entry.text.trim() !== '')
            .map((entry) => (
              <Line key={`e-${call.key}-${entry.id}`} entry={entry} you={words.you} assistant={words.assistant} />
            ))}
        </div>
      ))}
      {lead !== undefined && <div className="cpm-voice-lead">{lead}</div>}
      {items.length === 0 ? (
        <div className="cpm-voice-empty" style={{ color: TEXT_TERTIARY }}>
          {emptyText}
        </div>
      ) : (
        items.map((item) =>
          item.kind === 'delegation' ? (
            <DelegationChip key={`d-${item.taskId}`} taskId={item.taskId} />
          ) : item.kind === 'tool' ? (
            <ToolLine key={`t-${item.tool.toolCallId}`} tool={item.tool} />
          ) : (
            <Line key={`l-${item.entry.id}`} entry={item.entry} you={words.you} assistant={words.assistant} />
          ),
        )
      )}
    </div>
  );
}
