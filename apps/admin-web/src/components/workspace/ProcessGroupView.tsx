/**
 * 对话流过程组（Codex 式收纳）：同一回合的模型思考 / 「已转入后台任务」/ 后台中间消息 / 「后台已返回」四合一
 * （分组纯函数在 store/processGroups.ts）。组头一行 = 状态点 · 状态词 · N 步 · 耗时 · 摘要 · 任务原话 · ∨，三态：
 * - 进行中且在流尾：自动展开，组头按最新结构化进度写「执行工具 web_search · 第 3/8 轮 · 12 秒」（耗时由上层每秒刷新）；
 * - 进行中但对话已继续（不在流尾）：只剩组头一行实时摘要（右栏任务卡仍有全量）；
 * - 终态：延迟 1.5 s 折叠成「● 已完成 · 5 步 · 48 秒 · 结论摘要 [查看结论] ∨」；失败红点 + 一行原因；已停止灰点；
 *   鼠标悬停在组上时不折叠（移开再收）；prefers-reduced-motion 下即时、无动画。
 * 展开体：一行一步（taskStepOf 与右栏任务卡同口径；思考用 ThinkFold 可点开全文；中间消息自带的卡片随行），
 * live 尾行打字光标；页脚 DelegationResult（含「未口播」）+ 「查看轨迹」；回放页展开体换成页面给的任务过程（renderTaskPanel）。
 * 展开态按组 id 记在 store/processGroupExpanded（显式值优先，否则 live && isTail 自动）。
 * 状态点色与右栏任务卡同一份（statusDot.ts）；文字 + 图标不只靠颜色。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BulbOutlined, DownOutlined, RightOutlined, UpOutlined } from '@ant-design/icons';
import { Link, useInRouterContext } from 'react-router-dom';
import { formatDurationShort } from '../../api/sessions';
import { useMessages } from '../../i18n/messages';
import { useProcessGroupExpanded, effectiveExpanded } from '../../store/processGroupExpanded';
import { thinkCount, type ProcessGroup, type ProcessStep } from '../../store/processGroups';
import { prefersReducedMotion } from '../../utils/audio';
import { CardRenderer } from './CardRenderer';
import { DelegationResult } from './DelegationResult';
import { formatPhase } from './delegationMessages';
import { RUNNING_HALO, STATUS_DOT, STEP_DOT } from './statusDot';
import { ThinkFold } from './TaskEventView';
import { taskStepOf, type TaskStep } from './taskEvents';
import { ACCENT, BORDER_SUBTLE, FONT_UTILITY, STATUS_CRITICAL, TEXT_PRIMARY, TEXT_SECONDARY } from '../../theme/tokens';

/** 终态后延迟这么久再折叠（给正在读的人一点时间；prefers-reduced-motion 下即时）。 */
export const SETTLE_COLLAPSE_MS = 1_500;
/** 展开体步骤列表最高这么高，超出内部滚动（live 时贴底）。 */
const STEPS_MAX_HEIGHT = 320;

/** 一行预览：压掉换行与连续空白；进行中取尾部（最新的在后面）。 */
function previewOf(text: string, tail: boolean, max = 80): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return tail ? `…${flat.slice(-max)}` : `${flat.slice(0, max)}…`;
}

const linkButtonStyle: React.CSSProperties = { font: 'inherit', border: 0, background: 'transparent', padding: 0, cursor: 'pointer', color: ACCENT, fontSize: 12, display: 'inline-flex', alignItems: 'center', gap: 4, flex: 'none' };

function StepRow({ step, card, resolveCard }: { step: TaskStep; card?: unknown; resolveCard?: (card: unknown) => unknown }) {
  return (
    <li style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 12.5, color: TEXT_SECONDARY, lineHeight: '20px' }}>
      <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', marginTop: 6, flex: 'none', background: STEP_DOT[step.kind] }} />
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={step.detail}>
          <b style={{ color: TEXT_PRIMARY, fontWeight: 500 }}>{step.label}</b>
          {step.detail !== '' && <span> · {step.detail}</span>}
        </div>
        {card !== undefined && <CardRenderer card={resolveCard !== undefined ? resolveCard(card) : card} />}
      </div>
    </li>
  );
}

/** 「查看轨迹 ›」：在路由内走 Link（不整页刷新、不断会话），测试 / 无路由环境退回普通链接。 */
function TraceLink({ href, label }: { href: string; label: string }) {
  const inRouter = useInRouterContext();
  const style: React.CSSProperties = { ...linkButtonStyle, color: TEXT_SECONDARY, textDecoration: 'none' };
  const body = (
    <>
      {label} <RightOutlined style={{ fontSize: 10 }} />
    </>
  );
  return inRouter ? (
    <Link to={href} style={style}>
      {body}
    </Link>
  ) : (
    <a href={href} style={style}>
      {body}
    </a>
  );
}

export function ProcessGroupView({
  group,
  title,
  isTail,
  replayPanel,
  traceHref,
  resolveCard,
}: {
  group: ProcessGroup;
  /** 任务原话（缺芯片时由上层按 delegationEvents 补）；思考组为 ''。 */
  title: string;
  /** 其后再无条目：进行中的组才自动展开。 */
  isTail: boolean;
  /** 回放页：展开体换成页面给的任务过程。 */
  replayPanel?: () => ReactNode;
  /** 「查看轨迹」去向（缺省不出链接）。 */
  traceHref?: string;
  /** 卡片实时态换取（交互卡点选后 card.update 刷新）。 */
  resolveCard?: (card: unknown) => unknown;
}) {
  const m = useMessages();
  const words = m.activity.process;
  const explicit = useProcessGroupExpanded((state) => state.expanded[group.id]);
  const setExplicit = useProcessGroupExpanded((state) => state.set);
  // 终态瞬间不抢读：live → 终态那一刻先按住 1.5 s（渲染期派生，静态渲染也成立；定时器在 effect 里）
  const [hold, setHold] = useState(false);
  const [prevLive, setPrevLive] = useState(group.live);
  if (prevLive !== group.live) {
    setPrevLive(group.live);
    if (!group.live && explicit === undefined && isTail) setHold(true);
  }
  const hoverRef = useRef(false);
  const pendingCollapseRef = useRef(false);
  useEffect(() => {
    if (!hold) return;
    const timer = window.setTimeout(() => {
      if (hoverRef.current) pendingCollapseRef.current = true;
      else setHold(false);
    }, prefersReducedMotion() ? 0 : SETTLE_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [hold]);
  const [openConclusion, setOpenConclusion] = useState(false);
  // 显式值优先；否则流尾的进行中组自动展开；终态后的按住期也算展开
  const expanded = explicit ?? (effectiveExpanded(undefined, group.live, isTail) || hold);
  const stepsRef = useRef<HTMLUListElement | null>(null);
  // live 时新步骤到达贴底（观察流语义：最新的最重要）
  useEffect(() => {
    const el = stepsRef.current;
    if (el !== null && group.live) el.scrollTop = el.scrollHeight;
  }, [group.steps.length, group.live]);

  const isThink = group.delegationId === undefined;
  const status = group.status;
  const failed = status === 'failed';
  const toggle = (): void => {
    setExplicit(group.id, !expanded);
    if (expanded) setOpenConclusion(false);
  };

  // ── 组头文字：状态词 + 若干段 + 摘要 ──
  let main: string;
  const parts: string[] = [];
  let summary = '';
  const lastThink = [...group.steps].reverse().find((step): step is Extract<ProcessStep, { kind: 'think' }> => step.kind === 'think');
  if (isThink) {
    main = group.live ? words.thinkingLive : words.thinking;
    if (!group.live) parts.push(words.segments(thinkCount(group)));
    if (lastThink !== undefined) summary = previewOf(lastThink.text, group.live);
  } else if (group.live) {
    const lastStep = group.lastStep !== undefined ? taskStepOf({ kind: group.lastStep.msgKind, content: group.lastStep.content }, m.chat.taskCard.step, m.activity.taskKinds) : undefined;
    main =
      status === 'queued'
        ? words.queued
        : status === 'cancelling'
          ? words.cancelling
          : group.progress !== undefined
            ? formatPhase(group.progress, m.activity)
            : lastStep !== undefined
              ? `${lastStep.label}${lastStep.detail !== '' ? ` · ${lastStep.detail}` : ''}`
              : words.running;
    if (group.progress !== undefined) parts.push(m.activity.progress.round(group.progress.round, group.progress.maxRounds));
    if (group.progress?.subtasks !== undefined) parts.push(words.subtasks(group.progress.subtasks.done, group.progress.subtasks.total));
    parts.push(formatDurationShort(group.elapsedMs));
  } else {
    main = status === 'done' ? words.done : status === 'failed' ? words.failed : status === 'cancelled' ? words.cancelled : words.running;
    // 回放页流里没有中间消息（过程在展开体的任务过程里）：步数为 0 时不写「0 步」
    if (group.steps.length > 0) parts.push(words.steps(group.steps.length));
    if (group.steps.length > 0 || group.conclusion !== undefined) parts.push(formatDurationShort(group.elapsedMs));
    summary = group.conclusion?.summary ?? '';
  }
  const afterEnd = group.conclusion?.afterEnd === true;
  const dot = isThink ? undefined : STATUS_DOT[status === 'thinking' || status === 'idle' ? 'queued' : status];
  const resultLabel = group.conclusion === undefined ? '' : group.conclusion.status === 'done' ? m.activity.result.viewDone : group.conclusion.status === 'failed' ? m.activity.result.viewFailed : m.activity.result.viewCancelled;
  const aria = isThink ? words.thinkAria : words.groupAria(title !== '' ? title : main);

  return (
    <section
      className={expanded ? 'cpm-process-group cpm-process-group-open' : 'cpm-process-group'}
      aria-label={aria}
      onMouseEnter={() => {
        hoverRef.current = true;
      }}
      onMouseLeave={() => {
        hoverRef.current = false;
        if (pendingCollapseRef.current) {
          pendingCollapseRef.current = false;
          setHold(false);
        }
      }}
      style={{ borderLeft: `2px solid ${expanded ? ACCENT : BORDER_SUBTLE}`, paddingLeft: 10, minWidth: 0, color: TEXT_SECONDARY, fontSize: 12.5 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? words.collapse : words.expand}
          onClick={toggle}
          style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 8, font: 'inherit', border: 0, background: 'transparent', padding: '2px 0', cursor: 'pointer', textAlign: 'left', color: 'inherit', fontSize: 12.5, lineHeight: '20px' }}
        >
          {isThink ? (
            <BulbOutlined aria-hidden style={{ fontSize: 12, flex: 'none' }} />
          ) : (
            <span aria-hidden className={group.live ? 'cpm-process-dot cpm-process-dot-live' : 'cpm-process-dot'} style={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', background: dot, boxShadow: group.live ? `0 0 0 3px ${RUNNING_HALO}` : undefined }} />
          )}
          <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            <span style={{ color: failed ? STATUS_CRITICAL : TEXT_PRIMARY, fontWeight: 500 }}>{main}</span>
            {afterEnd && (
              <span title={words.afterEnd} style={{ color: TEXT_SECONDARY }}>
                {' · '}
                {words.afterEndShort}
              </span>
            )}
            {parts.map((part, index) => (
              <span key={index} style={{ fontFamily: /\d/.test(part) ? FONT_UTILITY : undefined, fontSize: 12 }}>
                {' · '}
                {part}
              </span>
            ))}
            {summary !== '' && <span style={{ color: failed ? STATUS_CRITICAL : TEXT_SECONDARY }}> · {summary}</span>}
            {group.live && !expanded && (isThink || group.steps.length === 0) && <span className="cpm-typing-caret" aria-hidden />}
          </span>
          {title !== '' && (
            <span title={title} style={{ flex: 'none', maxWidth: 200, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11.5, color: TEXT_SECONDARY }}>
              {title}
            </span>
          )}
          {expanded ? <UpOutlined aria-hidden style={{ fontSize: 9, flex: 'none' }} /> : <DownOutlined aria-hidden style={{ fontSize: 9, flex: 'none' }} />}
        </button>
        {!expanded && group.conclusion !== undefined && group.conclusion.summary !== '' && (
          <button
            type="button"
            style={linkButtonStyle}
            onClick={() => {
              setOpenConclusion(true);
              setExplicit(group.id, true);
            }}
          >
            {resultLabel}
          </button>
        )}
      </div>

      {expanded && (
        <div className="cpm-process-body" style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 6 }}>
          {(group.steps.length > 0 || (group.live && !isThink)) && (
            <ul ref={stepsRef} style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2, maxHeight: STEPS_MAX_HEIGHT, overflowY: 'auto' }}>
              {group.steps.map((step) =>
                step.kind === 'think' ? (
                  <li key={step.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', lineHeight: '20px' }}>
                    <span aria-hidden style={{ width: 8, height: 8, borderRadius: '50%', marginTop: 6, flex: 'none', background: STEP_DOT.think }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <ThinkFold text={step.text} live={step.open === true} fontSize={12} />
                    </div>
                  </li>
                ) : (
                  <StepRow key={step.id} step={taskStepOf({ kind: step.msgKind, content: step.content }, m.chat.taskCard.step, m.activity.taskKinds)} card={step.card} {...(resolveCard !== undefined ? { resolveCard } : {})} />
                ),
              )}
              {group.live && !isThink && (
                <li style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12.5, lineHeight: '20px' }}>
                  <span aria-hidden className="cpm-process-dot cpm-process-dot-live" style={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', background: STATUS_DOT.running, boxShadow: `0 0 0 3px ${RUNNING_HALO}` }} />
                  <span>
                    {status === 'queued' ? words.queued : status === 'cancelling' ? words.cancelling : words.processing}
                    <span className="cpm-typing-caret" aria-hidden />
                  </span>
                </li>
              )}
            </ul>
          )}
          {replayPanel !== undefined ? (
            replayPanel()
          ) : (
            <>
              {group.conclusion !== undefined && group.delegationId !== undefined && (
                <div>
                  {afterEnd && <div style={{ fontSize: 12, color: TEXT_SECONDARY }}>{words.afterEnd}</div>}
                  <DelegationResult key={openConclusion ? 'open' : 'closed'} delegationId={group.delegationId} summary={group.conclusion.summary} status={group.conclusion.status} fontSize={12.5} defaultOpen={openConclusion} />
                </div>
              )}
              {traceHref !== undefined && (
                <div>
                  <TraceLink href={traceHref} label={words.viewTrace} />
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
