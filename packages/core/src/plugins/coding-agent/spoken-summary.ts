/**
 * 口播摘要：agent 每轮结尾按约定输出一行「【口播摘要】……」，回填 O5 的只有这一句（红线 §14.4：回填 ≤2KB、结论可直接口播）。
 * agent 没按约定写时按正文末段兜底（去掉代码块 / Markdown 标记，取前两句）。
 */
import { SPOKEN_SUMMARY_MARKER, type PromptLanguageBase } from '@cpmo/protocol';

export interface RunInstructionsInput {
  agentLabel: string;
  cwd: string;
  workspaceName?: string;
  /** scratch = 没有登记工作区，跑在临时目录。 */
  isolation: 'direct' | 'worktree' | 'scratch';
  branch?: string;
  summaryMaxChars: number;
  /** 用户自定义的额外说明（coding-agent.extraInstructions）。 */
  extra?: string;
  /** 口播总结的语言（coding 前台的界面语言；缺省中文）。 */
  language?: PromptLanguageBase;
  /** 同一个普通文件夹里此刻也在改的别的会话（agent 名 + 在做的事）：提醒别动它们的文件。 */
  sharedWith?: Array<{ agent: string; title: string }>;
}

/** 英文口播的长度：字数上限折半当词数上限（念起来时长相当），截断预算按每词约 6 个字符放宽。 */
export function englishSummaryWords(maxChars: number): number {
  return Math.max(15, Math.round(maxChars / 2));
}
export function summaryClipChars(maxChars: number, language: PromptLanguageBase | undefined): number {
  return language === 'en' ? englishSummaryWords(maxChars) * 8 : maxChars;
}

/** 附在任务正文尾部的运行说明（agent 看得到，用户的原话在前）。 */
export function runInstructions(input: RunInstructionsInput): string {
  if (input.language === 'en') return runInstructionsEn(input);
  const where =
    input.isolation === 'scratch'
      ? `工作目录是一个临时目录（${input.cwd}），用户还没有指定代码仓库；如果这件事需要改某个仓库，说明需要用户先在 CPM-o Desktop 里登记工作区。`
      : input.isolation === 'worktree'
        ? `工作目录是工作区「${input.workspaceName ?? ''}」的独立 git worktree（${input.cwd}，分支 ${input.branch ?? ''}），只在这里改动。`
        : `工作目录是用户的工作区「${input.workspaceName ?? ''}」（${input.cwd}），这是用户真实的代码目录，改动直接生效。`;
  const lines = [
    '',
    '---',
    `（以下是 CPM-o Desktop 的运行说明，不是用户的话）你是被语音助手委派的 ${input.agentLabel}，用户通过语音和语音助手对话，上面是用户的原话（可能有语音识别错字，按上下文理解）。`,
    // 2026-12-03 case：委派原文带了「让后台的 coding agent 去看」，Codex 把它当成要再派一个子 agent，起了子线程空等两分多钟
    `用户说的「后台」「coding agent」「让 agent 去做」指的就是你：直接在工作目录里动手，不要再委派或另起子 agent。`,
    where,
    ...sharedLines(input, 'zh'),
    '需要用户拍板（方案取舍、缺少关键信息、不可逆操作）时，用 ask_user 工具提一个简短的问题，不要自己编造；能合理假设的就直接做，并在结果里说明假设。',
    `完成后，最后单独一行按这个格式输出：${SPOKEN_SUMMARY_MARKER}一句不超过 ${input.summaryMaxChars} 字的中文口语总结，说清做了什么、结果如何、用户还需要做什么。这句会被直接念给用户听：不要代码、路径、Markdown 和英文缩写堆砌。`,
  ];
  const extra = input.extra?.trim();
  if (extra !== undefined && extra !== '') lines.push(extra);
  return lines.join('\n');
}

/** 同目录有别的会话在改：一句提醒（agent 说明，不进 MiniCPM-o 5.5 prompt）。 */
function sharedLines(input: RunInstructionsInput, language: 'zh' | 'en'): string[] {
  const peers = input.sharedWith ?? [];
  if (peers.length === 0) return [];
  if (language === 'en') {
    const who = peers.map((peer) => `${peer.agent} is working on "${peer.title}"`).join('; ');
    return [`Heads-up: in this same folder, ${who}. Don't edit the files it is changing; if your work conflicts with it, ask the user first with ask_user.`];
  }
  const who = peers.map((peer) => `${peer.agent} 正在做「${peer.title}」`).join('；');
  return [`注意：同一目录里 ${who}。不要改它正在改的文件，有冲突先用 ask_user 问用户。`];
}

/** 英文界面（coding 前台选了 English）：同一份说明的英文版；口播摘要标记照旧（timelineView / spokenConclusion 按它切）。 */
function runInstructionsEn(input: RunInstructionsInput): string {
  const where =
    input.isolation === 'scratch'
      ? `The working directory is a scratch folder (${input.cwd}); the user hasn't picked a code repository yet. If this needs changes in a repository, say the user must first register a workspace in CPM-o Desktop.`
      : input.isolation === 'worktree'
        ? `The working directory is a separate git worktree of workspace "${input.workspaceName ?? ''}" (${input.cwd}, branch ${input.branch ?? ''}); only change things here.`
        : `The working directory is the user's workspace "${input.workspaceName ?? ''}" (${input.cwd}). This is the user's real code; changes take effect directly.`;
  const lines = [
    '',
    '---',
    `(Run notes from CPM-o Desktop, not the user's words.) You are ${input.agentLabel}, delegated by a voice assistant. The user talks to the voice assistant by voice; the text above is what the user said (it may contain speech-recognition errors — read it in context).`,
    `When the user says "the backend", "the coding agent" or "have the agent do it", that means you: do the work directly in the working directory; don't delegate again or start a sub-agent.`,
    where,
    ...sharedLines(input, 'en'),
    "When the user must decide (a trade-off, missing key information, an irreversible step), ask one short question with the ask_user tool instead of guessing; if a reasonable assumption works, just do it and state the assumption in the result.",
    `When done, end with a separate last line in this format: ${SPOKEN_SUMMARY_MARKER}one spoken English sentence of at most ${englishSummaryWords(input.summaryMaxChars)} words saying what you did, how it turned out, and what the user still needs to do. It will be read aloud to the user: no code, paths, Markdown or piles of abbreviations.`,
  ];
  const extra = input.extra?.trim();
  if (extra !== undefined && extra !== '') lines.push(extra);
  return lines.join('\n');
}

/** 去掉 Markdown 标记与代码块，压平空白。 */
export function plainSpoken(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, '')
    .replace(/[*_~]{1,3}([^*_~\n]+)[*_~]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipChars(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** 前 n 句（中英文句末标点）。 */
function leadingSentences(text: string, n: number): string {
  const parts = text.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [text];
  return parts.slice(0, n).join('').trim();
}

export interface SpokenSplit {
  /** agent 写的口播摘要（没有则 undefined）。 */
  summary?: string;
  /** 去掉摘要行后的正文。 */
  body: string;
}

/** 取最后一个「【口播摘要】」行（agent 可能在中途也提到这个词，以最后一处为准）。 */
export function splitSpokenSummary(text: string, maxChars: number): SpokenSplit {
  const index = text.lastIndexOf(SPOKEN_SUMMARY_MARKER);
  if (index < 0) return { body: text.trim() };
  const after = text.slice(index + SPOKEN_SUMMARY_MARKER.length);
  const lineEnd = after.search(/\n\s*\n/);
  const raw = (lineEnd >= 0 ? after.slice(0, lineEnd) : after).replace(/^[\s:：]+/, '');
  const summary = clipChars(plainSpoken(raw), maxChars);
  const body = `${text.slice(0, index)}${lineEnd >= 0 ? after.slice(lineEnd) : ''}`.trim();
  return summary !== '' ? { summary, body } : { body };
}

/** 没有口播摘要时的兜底：正文最后一段（结论通常在最后），去标记后取前两句。 */
export function fallbackSummary(body: string, maxChars: number): string {
  const paragraphs = body
    .replace(/```[\s\S]*?```/g, '\n\n')
    .split(/\n\s*\n/)
    .map((paragraph) => plainSpoken(paragraph))
    .filter((paragraph) => paragraph.length >= 4);
  const last = paragraphs[paragraphs.length - 1] ?? '';
  return clipChars(leadingSentences(last, 2), maxChars);
}

/** 一轮的口播结论：摘要优先，兜底取正文；都没有给一句通用说法。 */
export function spokenConclusion(
  text: string,
  agentLabel: string,
  maxChars: number,
  language?: PromptLanguageBase,
): { spoken: string; body: string; fromMarker: boolean } {
  const budget = summaryClipChars(maxChars, language);
  const split = splitSpokenSummary(text, budget);
  if (split.summary !== undefined) return { spoken: split.summary, body: split.body, fromMarker: true };
  const fallback = fallbackSummary(split.body, budget);
  const done = language === 'en' ? `${agentLabel} is done; details are on screen.` : `${agentLabel} 做完了，详情在屏幕上。`;
  return { spoken: fallback !== '' ? fallback : done, body: split.body, fromMarker: false };
}
