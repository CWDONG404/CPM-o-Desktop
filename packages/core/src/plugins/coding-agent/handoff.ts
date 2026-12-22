/**
 * 同一会话里换 agent 时的交接：一个 coding 会话可以先给 Codex 做、再交给 Claude Code「再做一下」。
 * 新接手的 agent 看不到别人的上下文（各 agent 只续接自己的 ACP 会话），所以把它没见过的那几轮
 * （它从没参与过 = 之前全部；参与过 = 它上一轮之后别人做的）连同工作目录里未提交的改动一起附在这一轮前面。
 *
 * 纪律：不替用户回退任何改动——只说明改动是上一个 agent 做的、用户可能不满意，交给接手的 agent 判断，
 * 丢弃改动（git reset / checkout / clean / stash）要先问用户（这类命令本来也只能点卡片批准）。
 */
import type { CodingTurn } from '@cpmo/protocol';

/** 最多交接最近几轮。 */
export const HANDOFF_MAX_TURNS = 6;
const PROMPT_MAX_CHARS = 600;
const RESULT_MAX_CHARS = 1_200;
const DIRTY_MAX_LINES = 30;
const NOTE_MAX_CHARS = 8_000;

const STATUS_TEXT: Record<CodingTurn['status'], string> = { running: '进行中', done: '已完成', failed: '失败', cancelled: '被停止' };

function clip(text: string, max: number): string {
  const flat = text.trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/**
 * 接手的 agent 没见过的轮次（按时间正序）：它上一轮之后别的 agent 做的；它从没做过就是全部。
 * 老数据的轮次没记 agent，按 fallbackProfile（换手前会话的当前 agent）算。只剩自己的轮次时返回空（不用交接）。
 */
export function handoffTurns(
  prior: readonly CodingTurn[],
  self: string,
  fallbackProfile: string,
  ownerOf: (turn: CodingTurn) => string = (turn) => turn.profile ?? fallbackProfile,
): CodingTurn[] {
  let lastOwn = -1;
  prior.forEach((turn, index) => {
    if (ownerOf(turn) === self) lastOwn = index;
  });
  return prior.slice(lastOwn + 1).filter((turn) => ownerOf(turn) !== self && turn.status !== 'running').slice(-HANDOFF_MAX_TURNS);
}

/**
 * 按 Agent 会话算交接（同一种 agent 可以有好几个 Agent 会话，各自只看过自己跑的那几轮）：
 * self = 接手的 Agent 会话；老轮次没记 Agent 会话的按 agent 种类归（与迁移一致）。新开的 Agent 会话 = 之前全部（最近几轮）。
 */
export function handoffTurnsForAgentSession(prior: readonly CodingTurn[], agentSessionId: string, fallbackProfile: string): CodingTurn[] {
  return handoffTurns(prior, agentSessionId, fallbackProfile, (turn) => turn.agentSessionId ?? `profile:${turn.profile ?? fallbackProfile}`);
}

export interface HandoffNoteInput {
  turns: ReadonlyArray<CodingTurn & { agentLabel: string }>;
  /** 接手的 Agent 会话之前在这个会话里做过（续接它自己的会话）。 */
  resumed: boolean;
  /** git status --porcelain 的行（不是 git 仓库 / 没取到为 undefined）。 */
  dirty?: readonly string[];
}

export function handoffNote(input: HandoffNoteInput): string {
  const head = `【交接】这个会话里，${input.resumed ? '在你上一轮之后' : '在你接手之前'}，别的 agent 做过下面这些（你没有看到过）：`;
  const blocks = input.turns.map((turn) => {
    const lines = [`${turn.agentLabel}（${STATUS_TEXT[turn.status]}）`, `   任务：${clip(turn.prompt, PROMPT_MAX_CHARS)}`];
    const outcome = turn.status === 'failed' && turn.error !== undefined ? `出错：${turn.error}` : (turn.result ?? turn.summary);
    if (outcome !== undefined && outcome.trim() !== '') lines.push(`   结果：${clip(outcome, RESULT_MAX_CHARS).replace(/\n/g, '\n   ')}`);
    return lines.join('\n');
  });
  const tail: string[] = [];
  if (input.dirty !== undefined && input.dirty.length > 0) {
    tail.push('', '工作目录里现在有未提交的改动（git status --porcelain；可能是上面的 agent 改的）：', ...input.dirty.slice(0, DIRTY_MAX_LINES));
    if (input.dirty.length > DIRTY_MAX_LINES) tail.push(`…另有 ${input.dirty.length - DIRTY_MAX_LINES} 个文件`);
  }
  tail.push(
    '',
    '用户现在把事情交给你。用户说「刚才那个」「再做一遍」「重做」时，指的就是上面最近的一轮。',
    '上面的结果和改动是别的 agent 做的，用户可能并不满意：先看清现状，再决定在它上面改还是推翻重做；不要不经用户同意就丢弃这些改动（git reset / checkout / clean / stash 之类）。',
  );
  // 太长就从最早的一轮往后丢（最近一轮总是保留）
  const compose = (kept: string[]): string => [head, ...kept.map((block, index) => `${index + 1}. ${block}`), ...tail].join('\n');
  let kept = blocks;
  while (kept.length > 1 && compose(kept).length > NOTE_MAX_CHARS) kept = kept.slice(1);
  return compose(kept);
}
