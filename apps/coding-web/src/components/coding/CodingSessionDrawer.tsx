/**
 * 右侧 agent 会话抽屉（/coding/:id）：头部（agent / 状态 / 工作区 / 目录 / 分支）+ 动作（停止 / 关闭 / 删除 / 复制接手命令 / 查看改动）
 * + 轮次（需求、来源、状态、口播摘要、完整结果折叠、错误、运行详情）+ 正在进行（进度 / 在等你的事；等的卡片在队列里就地出 PromptCard）
 * + 底部直接打字给 agent（在跑 = 追加；否则新一轮；旁边选下一轮交给谁：会话里已有的某个 Agent 会话，或新开一个——新开的拿到交接、不续之前的上下文）。
 * 每轮标出是哪个 Agent 会话做的（同种 agent 有多个时带序号「Claude Code #2」）；换了 Agent 会话的那一轮上方出一条「换成 X 接手」。
 * 有 2 个以上 Agent 会话时头部出一排筛选（全部 / 每个 Agent 会话）；左栏点子行 = 聚焦到它（筛它的轮次、下一句交给它）。
 * worktree 会话多一个「合回主目录」。会话本体取 store（推送实时），轮次取 GET /coding/sessions/:id（推送回写缓存）。
 */
import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { ArrowUpOutlined, BranchesOutlined, CloseOutlined, CopyOutlined, DeleteOutlined, DiffOutlined, FolderOutlined, MergeOutlined, PoweroffOutlined, StopOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { Button, Checkbox, Input, Modal, Popconfirm, Select, Tooltip, Typography, message } from 'antd';
import { useNavigate } from 'react-router-dom';
import type { CodingSession, CodingTurn } from '@cpmo/protocol';
import {
  closeCodingSession,
  codingSessionKey,
  deleteCodingSession,
  fetchCodingSession,
  mergeCodingSession,
  sendToCodingSession,
  stopCodingSession,
  type CodingSendTarget,
} from '../../api/coding';
import { ApiError } from '../../api/http';
import { formatClock } from '../../api/sessions';
import { photoImageUrl } from '../../api/photos';
import { useMessages } from '../../i18n/messages';
import { useCoding } from '../../store/coding';
import { usePrompts } from '../../store/prompts';
import { FONT_UTILITY } from '../../theme/tokens';
import { CollapsibleText } from '../CollapsibleText';
import { PromptCard } from '../prompts/PromptCard';
import { AgentRunDrawer } from '../agent-runs/AgentRunDrawer';
import { AgentMark } from './AgentMark';
import { CODING_STATUS_COLOR } from './codingText';
import { CodingDiffView } from './CodingDiffView';
import { TurnTimeline } from './TurnTimeline';

const HTTP_NOT_FOUND = 404;
const NO_PROFILES: never[] = [];
/** 目录标签只显示最后两级（完整路径在提示里，点一下复制）。 */
const shortPath = (dir: string): string => {
  const parts = dir.split(/[\\/]/).filter((part) => part !== '');
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : dir;
};
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 这一轮是哪个 Agent 会话做的（key 区分同种 agent 的不同会话）及展示名；老数据没记：按档位 / 会话当前的算。 */
function useTurnAgent(turn: CodingTurn | undefined, session: CodingSession | undefined): { key: string; profile: string; label: string } | undefined {
  const profiles = useCoding((state) => state.front?.profiles);
  const own = turn?.agentSessionId !== undefined ? session?.agentSessionList.find((item) => item.id === turn.agentSessionId) : undefined;
  if (own !== undefined) return { key: own.id, profile: own.profile, label: own.label };
  const profile = turn?.profile ?? session?.profile;
  if (profile === undefined) return undefined;
  const label = profiles?.find((item) => item.name === profile)?.label ?? (profile === session?.profile ? session.profileLabel : profile);
  return { key: `profile:${profile}`, profile, label };
}

/** 下一轮交给谁（编码进 Select 的值）：as:<Agent 会话 id> / new:<档位>。 */
const CHOICE_SESSION = 'as:';
const CHOICE_NEW = 'new:';
function sendTarget(choice: string | undefined, session: CodingSession | undefined): CodingSendTarget {
  if (choice === undefined || session === undefined) return {};
  if (choice.startsWith(CHOICE_NEW)) return { newAgent: choice.slice(CHOICE_NEW.length) };
  const id = choice.slice(CHOICE_SESSION.length);
  return id === session.currentAgentSessionId ? {} : { agentSessionId: id };
}

function TurnBlock({
  turn,
  previous,
  session,
  isLast,
  onOpenRun,
  onGrow,
}: {
  turn: CodingTurn;
  previous: CodingTurn | undefined;
  session: CodingSession | undefined;
  isLast: boolean;
  onOpenRun(runId: string): void;
  onGrow?(): void;
}) {
  const words = useMessages().coding;
  // 过程默认收起；最后一轮默认展开（刚跑完时接着看得到它做了什么，不会一跑完就收成一个框）
  const [showProcess, setShowProcess] = useState(isLast);
  useEffect(() => setShowProcess(isLast), [isLast]);
  /** 展开的过程里已经有 agent 的正文（含最终回答）：结果区不再重复。 */
  const [processCovers, setProcessCovers] = useState(false);
  const agent = useTurnAgent(turn, session);
  const previousAgent = useTurnAgent(previous, session);
  const switched = previous !== undefined && agent !== undefined && previousAgent !== undefined && agent.key !== previousAgent.key;
  const settled = turn.status !== 'running';
  const time = `${formatClock(turn.startedAt)}${turn.endedAt !== undefined ? `–${formatClock(turn.endedAt)}` : ''}`;
  return (
    <div className="cpm-turn" data-status={turn.status}>
      {switched && (
        <div className="cpm-turn-handoff">
          <AgentMark profile={agent.profile} label={agent.label} size={14} />
          <span>{words.drawer.handoff(previousAgent.label, agent.label)}</span>
        </div>
      )}
      <div className="cpm-turn-ask">
        <div className="cpm-turn-meta">
          {words.drawer.source[turn.source]} · {formatClock(turn.startedAt)}
        </div>
        <div className="cpm-turn-bubble is-user">{turn.prompt}</div>
        {turn.photos !== undefined && turn.photos.length > 0 && (
          <div className="cpm-turn-photos" role="group" aria-label={words.photo.turnPhotos(turn.photos.length)}>
            {turn.photos.map((photo) => (
              <a key={photo.id} href={photoImageUrl(photo.id)} target="_blank" rel="noreferrer" title={`${words.photo.open} · ${photo.width}×${photo.height}`}>
                <img src={photoImageUrl(photo.id)} alt="" loading="lazy" />
              </a>
            ))}
          </div>
        )}
      </div>
      {settled && (
        <div className="cpm-turn-reply">
          {agent !== undefined && <AgentMark profile={agent.profile} label={agent.label} size={24} />}
          <div className="cpm-turn-reply-main">
            <div className="cpm-turn-meta">
              {agent?.label}
              {turn.status !== 'done' && <span className={`cpm-turn-status is-${turn.status}`}>{words.turnStatus[turn.status]}</span>}
              <span className="cpm-turn-time">{time}</span>
              {turn.runIds.map((runId, index) => (
                <a key={runId} className="cpm-turn-link" onClick={() => onOpenRun(runId)}>
                  {words.drawer.runDetails}
                  {turn.runIds.length > 1 ? ` ${index + 1}` : ''}
                </a>
              ))}
            </div>
            <div className="cpm-turn-bubble is-agent">
              {turn.runIds.length > 0 && session !== undefined && (
                <>
                  <button type="button" className="cpm-tl-toggle" onClick={() => setShowProcess(!showProcess)} aria-expanded={showProcess}>
                    {showProcess ? words.timeline.hideProcess : words.timeline.showProcess}
                  </button>
                  {showProcess && (
                    <TurnTimeline
                      sessionId={session.id}
                      turnId={turn.id}
                      live={false}
                      onLoaded={setProcessCovers}
                      {...(turn.endedAt !== undefined ? { endedAt: turn.endedAt } : {})}
                      {...(onGrow !== undefined ? { onGrow } : {})}
                    />
                  )}
                </>
              )}
              {/* 最终回答直接显示（长了折叠）；没有正文时退回口播摘要。展开的过程里已经有回答时不重复 */}
              {showProcess && processCovers ? null : turn.result !== undefined && turn.result !== '' ? (
                <div className="cpm-turn-result-body">
                  <CollapsibleText text={turn.result} fontSize={12.5} expandLabel={words.drawer.expandResult} collapseLabel={words.drawer.collapseResult} />
                </div>
              ) : (
                turn.summary !== undefined && turn.summary !== '' && <div className="cpm-turn-summary">{turn.summary}</div>
              )}
              {turn.error !== undefined && turn.error !== '' && <div className="cpm-turn-error">{turn.error}</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function LiveSection({ session, turn, onStop, onGrow }: { session: CodingSession; turn: CodingTurn | undefined; onStop(): void; onGrow(): void }) {
  const words = useMessages().coding;
  const queue = usePrompts((state) => state.queue);
  const promptId = session.waiting?.promptId;
  const index = promptId !== undefined ? queue.findIndex((prompt) => prompt.id === promptId) : -1;
  if (session.status !== 'working' && session.status !== 'needs_you') return null;
  const needsYou = session.status === 'needs_you';
  return (
    <div className="cpm-turn-reply is-live" data-status={session.status}>
      <AgentMark profile={session.profile} label={session.profileLabel} size={24} statusColor={CODING_STATUS_COLOR[session.status]} pulse />
      <div className="cpm-turn-reply-main">
        <div className="cpm-turn-meta">
          {session.profileLabel}
          <span className={`cpm-turn-status is-${needsYou ? 'waiting' : 'running'}`}>{needsYou && session.waiting !== undefined ? words.waiting[session.waiting.kind] : words.drawer.live}</span>
          <span style={{ flex: 1 }} />
          <Button size="small" type="text" danger icon={<StopOutlined />} onClick={onStop} className="cpm-turn-stop">
            {words.drawer.stop}
          </Button>
        </div>
        <div className={`cpm-turn-bubble is-agent is-live${needsYou ? ' is-waiting' : ''}`}>
          {/* 正在做的这一轮：逐条显示 agent 的过程（说的话 / 思考 / 命令和输出 / 计划），每 1.5 秒刷新 */}
          {turn !== undefined && <TurnTimeline sessionId={session.id} turnId={turn.id} live onGrow={onGrow} />}
          {needsYou && session.waiting !== undefined ? (
            <div className="cpm-turn-waiting">{session.waiting.text}</div>
          ) : (
            <div className="cpm-turn-progress">
              <span className="cpm-typing" aria-hidden>
                <i />
                <i />
                <i />
              </span>
              <span>{session.progress !== undefined && session.progress !== '' ? session.progress : words.sidebar.workingLine}</span>
            </div>
          )}
          {index >= 0 && (
            <div style={{ marginTop: 8 }}>
              <PromptCard prompt={queue[index]!} inline />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function IconAction({ label, children, ...rest }: { label: string; children: ReactNode } & Omit<ComponentProps<typeof Button>, 'children'>) {
  return (
    <Tooltip title={label} placement="bottom" mouseEnterDelay={0.3}>
      <Button type="text" size="small" aria-label={label} icon={children} {...rest} />
    </Tooltip>
  );
}

export function CodingSessionDrawer({ sessionId, onClose }: { sessionId: string; onClose(): void }) {
  const m = useMessages();
  const words = m.coding;
  const navigate = useNavigate();
  const live = useCoding((state) => state.sessions.find((item) => item.id === sessionId));
  const linkTurns = useCoding((state) => state.linkTurns);
  const query = useQuery({ queryKey: codingSessionKey(sessionId), queryFn: () => fetchCodingSession(sessionId), retry: false });
  const session = live ?? query.data?.session;
  const turns = query.data?.turns ?? [];
  const [showDiff, setShowDiff] = useState(false);
  const [closing, setClosing] = useState(false);
  const [removeWorktree, setRemoveWorktree] = useState(false);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  /** 下一轮交给谁（as:<id> / new:<档位>；缺省 = 会话当前的 Agent 会话）。 */
  const [agentChoice, setAgentChoice] = useState<string | undefined>(undefined);
  /** 只看哪个 Agent 会话的轮次（缺省 = 全部）。 */
  const [agentFilter, setAgentFilter] = useState<string | undefined>(undefined);
  const [merging, setMerging] = useState(false);
  const agentFocus = useCoding((state) => state.agentFocus);
  const profiles = useCoding((state) => state.front?.profiles) ?? NO_PROFILES;
  const [runId, setRunId] = useState<string | undefined>(undefined);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (query.data !== undefined) linkTurns(query.data.turns);
  }, [query.data, linkTurns]);
  useEffect(() => {
    setShowDiff(false);
    setDraft('');
    setAgentChoice(undefined);
    setAgentFilter(undefined);
  }, [sessionId]);
  // 会话当前 Agent 会话变了（这一轮换手已经开始）：选择回到「跟会话」
  useEffect(() => setAgentChoice(undefined), [session?.currentAgentSessionId]);
  // 左栏点了子行：筛它的轮次、下一句交给它；点会话行本身：回到全部
  useEffect(() => {
    if (agentFocus === undefined || agentFocus.sessionId !== sessionId) return;
    const target = agentFocus.agentSessionId;
    setAgentFilter(target);
    setAgentChoice(target !== undefined ? `${CHOICE_SESSION}${target}` : undefined);
  }, [agentFocus, sessionId]);
  const lastTurn = turns[turns.length - 1];
  // 过程条目变多 / 后加载出来时：用户本来停在底部附近才跟着滚（往上翻着看时不打扰）。
  // 「在不在底部」按滚动事件记下的算——内容长高之后再量，距离已经变大，量不准
  const atBottom = useRef(true);
  useEffect(() => {
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    atBottom.current = true;
  }, [sessionId, turns.length, lastTurn?.status, session?.status]);

  const stickToBottom = (): void => {
    const element = scrollRef.current;
    if (element !== null && atBottom.current) element.scrollTop = element.scrollHeight;
  };
  const onBodyScroll = (): void => {
    const element = scrollRef.current;
    if (element !== null) atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 160;
  };

  const fail = (error: unknown): void => void message.error(words.drawer.failed(errorText(error)));
  const run = async (action: () => Promise<unknown>, success?: string): Promise<void> => {
    try {
      await action();
      if (success !== undefined) void message.success(success);
    } catch (error) {
      fail(error);
    }
  };

  const send = async (): Promise<void> => {
    const text = draft.trim();
    if (text === '' || sending) return;
    setSending(true);
    try {
      const result = await sendToCodingSession(sessionId, text, running ? {} : sendTarget(agentChoice, session));
      setDraft('');
      useCoding.getState().linkTask(result.taskId, sessionId);
      void message.success(result.appended ? words.drawer.appended : words.drawer.sent);
    } catch (error) {
      fail(error);
    } finally {
      setSending(false);
    }
  };

  const copyTakeover = (command: string): void => {
    void Promise.resolve()
      .then(() => navigator.clipboard.writeText(command))
      .then(() => message.success(words.drawer.copied))
      .catch(() => message.warning(command));
  };

  const notFound = query.isError && query.error instanceof ApiError && query.error.status === HTTP_NOT_FOUND && live === undefined;
  const running = session?.status === 'working' || session?.status === 'needs_you';
  const takeover = query.data?.takeover;
  const agentList = session?.agentSessionList ?? [];
  const currentChoice = session?.currentAgentSessionId !== undefined ? `${CHOICE_SESSION}${session.currentAgentSessionId}` : undefined;
  const visibleTurn = (turn: CodingTurn): boolean => agentFilter === undefined || turn.agentSessionId === agentFilter;
  const liveVisible = agentFilter === undefined || agentFilter === session?.currentAgentSessionId;
  const canMerge = session?.isolation === 'worktree' && session.branch !== undefined && session.branch !== '' && !running;
  const merge = async (): Promise<void> => {
    setMerging(true);
    try {
      const result = await mergeCodingSession(sessionId);
      void message.success(result.merged ? words.drawer.merged(result.target, result.commits) : words.drawer.nothingToMerge);
    } catch (error) {
      fail(error);
    } finally {
      setMerging(false);
    }
  };

  return (
    <div className="cpm-coding-drawer">
      <header className="cpm-drawer-head">
        <div className="cpm-drawer-title-row">
          {session !== undefined && <AgentMark profile={session.profile} label={session.profileLabel} size={36} statusColor={CODING_STATUS_COLOR[session.status]} pulse={running} />}
          <div className="cpm-drawer-title">
            <Typography.Text strong className="cpm-drawer-title-text">
              {session?.title ?? (notFound ? words.drawer.notFound : words.drawer.loading)}
            </Typography.Text>
            {session !== undefined && (
              <div className="cpm-drawer-sub">
                <span>{session.profileLabel}</span>
                <span className="cpm-drawer-status" data-status={session.status}>
                  {words.status[session.status]}
                </span>
              </div>
            )}
          </div>
          <div className="cpm-drawer-actions">
            {session !== undefined && (
              <>
                <IconAction label={showDiff ? words.drawer.hideChanges : words.drawer.viewChanges} className={showDiff ? 'is-on' : undefined} onClick={() => setShowDiff(!showDiff)}>
                  <DiffOutlined />
                </IconAction>
                {takeover !== undefined && takeover.command !== '' && (
                  <IconAction label={`${words.drawer.copyTakeover} · ${takeover.command}`} onClick={() => copyTakeover(takeover.command)}>
                    <CopyOutlined />
                  </IconAction>
                )}
                {canMerge && (
                  <Popconfirm title={words.drawer.mergeConfirm(session.branch ?? '')} onConfirm={() => void merge()} overlayStyle={{ maxWidth: 320 }}>
                    <span>
                      <IconAction label={words.drawer.merge} loading={merging}>
                        <MergeOutlined />
                      </IconAction>
                    </span>
                  </Popconfirm>
                )}
                {session.status !== 'closed' && (
                  <IconAction label={words.drawer.closeSession} onClick={() => setClosing(true)}>
                    <PoweroffOutlined />
                  </IconAction>
                )}
                <Popconfirm
                  title={words.drawer.deleteConfirm}
                  okButtonProps={{ danger: true }}
                  onConfirm={() =>
                    void run(async () => {
                      await deleteCodingSession(sessionId);
                      onClose();
                    }, words.drawer.deleted)
                  }
                >
                  <span>
                    <IconAction label={words.drawer.delete} danger>
                      <DeleteOutlined />
                    </IconAction>
                  </span>
                </Popconfirm>
                <span className="cpm-drawer-sep" aria-hidden />
              </>
            )}
            <IconAction label={words.drawer.close} onClick={onClose}>
              <CloseOutlined />
            </IconAction>
          </div>
        </div>
        {session !== undefined && (
          <div className="cpm-drawer-meta">
            <span className="cpm-drawer-chip" title={words.drawer.workspace}>
              <FolderOutlined /> {session.workspaceName ?? words.sidebar.scratch}
            </span>
            {session.branch !== undefined && session.branch !== '' && (
              <span className="cpm-drawer-chip is-mono" title={words.drawer.branch}>
                <BranchesOutlined /> {session.branch}
              </span>
            )}
            <Tooltip title={`${words.drawer.cwd}：${session.cwd}`} placement="bottom" mouseEnterDelay={0.4}>
              <button type="button" className="cpm-drawer-chip is-mono is-path" onClick={() => copyTakeover(session.cwd)}>
                {shortPath(session.cwd)}
              </button>
            </Tooltip>
          </div>
        )}
        {agentList.length >= 2 && (
          <div className="cpm-drawer-agent-filter" role="group" aria-label={words.drawer.filterHint}>
            <button type="button" className="cpm-drawer-agent-chip" aria-pressed={agentFilter === undefined} onClick={() => setAgentFilter(undefined)}>
              {words.drawer.filterAll}
            </button>
            {agentList.map((agent) => (
              <button key={agent.id} type="button" className="cpm-drawer-agent-chip" aria-pressed={agentFilter === agent.id} onClick={() => setAgentFilter(agent.id)}>
                <AgentMark profile={agent.profile} label={agent.label} size={12} />
                {agent.label}
              </button>
            ))}
          </div>
        )}
      </header>
      <div ref={scrollRef} className="cpm-coding-drawer-body" onScroll={onBodyScroll}>
        {showDiff && (
          <div className="cpm-drawer-diff">
            <CodingDiffView sessionId={sessionId} />
          </div>
        )}
        {query.isPending ? (
          <Typography.Text type="secondary">{words.drawer.loading}</Typography.Text>
        ) : turns.length === 0 && !notFound && !running ? (
          <Typography.Text type="secondary">{words.drawer.noTurns}</Typography.Text>
        ) : (
          turns.map(
            (turn, index) =>
              visibleTurn(turn) && (
                <TurnBlock
                  key={turn.id}
                  turn={turn}
                  previous={turns[index - 1]}
                  session={session}
                  isLast={index === turns.length - 1}
                  onOpenRun={setRunId}
                  {...(index === turns.length - 1 ? { onGrow: stickToBottom } : {})}
                />
              ),
          )
        )}
        {session !== undefined && liveVisible && (
          <LiveSection
            session={session}
            turn={lastTurn?.status === 'running' ? lastTurn : undefined}
            onStop={() => void run(() => stopCodingSession(sessionId), words.drawer.stopping)}
            onGrow={stickToBottom}
          />
        )}
        {session?.status === 'failed' && session.lastError !== undefined && lastTurn?.error === undefined && <div className="cpm-turn-error">{session.lastError}</div>}
      </div>
      {session !== undefined && (
        <div className="cpm-coding-drawer-input">
          <div className="cpm-composer">
            <Input.TextArea
              variant="borderless"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              autoSize={{ minRows: 1, maxRows: 6 }}
              placeholder={running ? words.drawer.inputPlaceholderRunning : words.drawer.inputPlaceholder}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
            />
            {profiles.length > 0 && (
              <Tooltip title={running ? words.drawer.agentLocked : words.drawer.agentPick}>
                <Select
                  size="small"
                  variant="borderless"
                  className="cpm-composer-agent"
                  popupMatchSelectWidth={false}
                  disabled={running}
                  value={agentChoice ?? currentChoice ?? `${CHOICE_NEW}${session.profile}`}
                  onChange={(value: string) => setAgentChoice(value === currentChoice ? undefined : value)}
                  options={[
                    ...(agentList.length > 0
                      ? [
                          {
                            label: words.drawer.agentPickSessions,
                            options: agentList.map((agent) => ({
                              value: `${CHOICE_SESSION}${agent.id}`,
                              label: (
                                <span className="cpm-composer-agent-option">
                                  <AgentMark profile={agent.profile} label={agent.label} size={14} />
                                  {agent.label}
                                </span>
                              ),
                            })),
                          },
                        ]
                      : []),
                    {
                      label: words.drawer.agentPickNew,
                      options: profiles.map((item) => ({
                        value: `${CHOICE_NEW}${item.name}`,
                        label: (
                          <span className="cpm-composer-agent-option">
                            <AgentMark profile={item.name} label={item.label} size={14} />
                            {words.drawer.newAgentOption(item.label)}
                          </span>
                        ),
                      })),
                    },
                  ]}
                />
              </Tooltip>
            )}
            <Button type="primary" shape="circle" size="small" icon={<ArrowUpOutlined />} aria-label={words.drawer.send} loading={sending} disabled={draft.trim() === ''} onClick={() => void send()} />
          </div>
        </div>
      )}
      <Modal
        open={closing}
        title={words.drawer.closeTitle}
        onCancel={() => setClosing(false)}
        okText={words.drawer.closeSession}
        onOk={() =>
          void run(async () => {
            const result = await closeCodingSession(sessionId, session?.isolation === 'worktree' && removeWorktree);
            setClosing(false);
            if (result.note !== undefined) void message.info(result.note);
          }, words.drawer.closed)
        }
      >
        <Typography.Paragraph type="secondary">{words.drawer.closeHint}</Typography.Paragraph>
        {session?.isolation === 'worktree' && (
          <Checkbox checked={removeWorktree} onChange={(event) => setRemoveWorktree(event.target.checked)}>
            {words.drawer.removeWorktree}
          </Checkbox>
        )}
      </Modal>
      <AgentRunDrawer runId={runId} onClose={() => setRunId(undefined)} />
      {notFound && (
        <div style={{ padding: 14 }}>
          <Button size="small" onClick={() => navigate('/')}>
            {words.drawer.close}
          </Button>
        </div>
      )}
    </div>
  );
}
