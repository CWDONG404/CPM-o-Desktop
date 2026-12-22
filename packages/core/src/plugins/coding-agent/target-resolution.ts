/**
 * 语音委派落到哪：哪个工作区、哪个 agent、续接哪个会话（纯函数，便于单测）。
 * - 工作区：话里点了名字 / 别名 / 目录名 → 它；否则当前工作区；否则只登记了一个 → 它；都没有 → 临时目录（scratch）。
 * - agent：话里点了 agent 名（含口语与误听）→ 它；否则沿用要续接的会话；否则工作区默认；否则全局默认。
 * - 会话：同工作区（+ 同 agent，点名时）最近一个没关闭的会话，在续接窗口内且话里没说「新开」→ 续接；否则新开。
 */
import { AGENT_PROFILE_ALIASES, type CodingWorkspace } from '@cpmo/protocol';
import type { StoredSession } from './store';

export function normalizeKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_.·・,，。:：'"“”‘’()（）/\\]+/g, '');
}

/** 话里点到的工作区（取最长命中，免得「harness」压过「cpm-harness」）。 */
export function matchWorkspace(text: string, workspaces: readonly CodingWorkspace[]): CodingWorkspace | undefined {
  const key = normalizeKey(text);
  if (key === '') return undefined;
  let best: { workspace: CodingWorkspace; length: number } | undefined;
  for (const workspace of workspaces) {
    const names = [workspace.name, ...workspace.aliases, basename(workspace.path)];
    for (const name of names) {
      const candidate = normalizeKey(name);
      if (candidate.length < 2 || !key.includes(candidate)) continue;
      if (best === undefined || candidate.length > best.length) best = { workspace, length: candidate.length };
    }
  }
  return best?.workspace;
}

function basename(dir: string): string {
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** 话里点到的 agent 档位（在给定档位里认；取最长命中）。 */
export function matchProfile(text: string, profiles: ReadonlyArray<{ name: string; label: string }>): string | undefined {
  const key = normalizeKey(text);
  if (key === '') return undefined;
  let best: { name: string; length: number } | undefined;
  const consider = (name: string, spoken: string): void => {
    const candidate = normalizeKey(spoken);
    if (candidate.length < 3 || !key.includes(candidate)) return;
    if (best === undefined || candidate.length > best.length) best = { name, length: candidate.length };
  };
  for (const profile of profiles) {
    consider(profile.name, profile.name);
    consider(profile.name, profile.label);
    const alias = AGENT_PROFILE_ALIASES.find((entry) => entry.profile === profile.name);
    for (const spoken of alias?.aliases ?? []) consider(profile.name, spoken);
    if (alias !== undefined) consider(profile.name, alias.label);
  }
  return best?.name;
}

/** 这几个字开头的说「新开一个」，指的是新开 Coding 会话（「新开一个会话」），不是新开 Agent 会话。 */
const SESSION_NOUN = /^(会话|对话|窗口|任务|session|conversation|chat)/;
/** 「换个新的」后面只跟这些（或什么都不跟）时，才算「换一个新的当前 agent」（「换个新的配色」不算）。 */
const FRESH_TAIL = /^(来|重来|从头|重新|接手|接着|agent|的agent)?$/;
const NEW_AGENT_CUE = /(?:新开|另开|再开|重新开|重开)(?:一|1)?个?(?:新的)?|开(?:一|1)?个?新的|(?:换|用|让|找|叫)(?:一|1)?个?新的|\b(?:another|new|fresh)\s+/gi;

/** 文本开头点到的 agent 档位（名字 / 展示名 / 别名紧跟在开头；取最长）。 */
function profileAtStart(text: string, profiles: ReadonlyArray<{ name: string; label: string }>): string | undefined {
  const key = normalizeKey(text);
  let best: { name: string; length: number } | undefined;
  const consider = (name: string, spoken: string): void => {
    const candidate = normalizeKey(spoken);
    if (candidate.length < 3 || !key.startsWith(candidate)) return;
    if (best === undefined || candidate.length > best.length) best = { name, length: candidate.length };
  };
  for (const profile of profiles) {
    consider(profile.name, profile.name);
    consider(profile.name, profile.label);
    const alias = AGENT_PROFILE_ALIASES.find((entry) => entry.profile === profile.name);
    for (const spoken of alias?.aliases ?? []) consider(profile.name, spoken);
    if (alias !== undefined) consider(profile.name, alias.label);
  }
  return best?.name;
}

/**
 * 「新开一个 Claude Code」「再开一个 Codex」「换个新的 Codex」「用一个新的 Claude Code 从头看」：在同一个 Coding 会话里新开一个
 * Agent 会话（之前的保留）。返回 { profile }＝点名的档位；只说「换个新的」没点名 → {}（＝当前这种 agent 再开一个）；不是这个意思 → undefined。
 * 「新开一个会话 / 对话」是新开 Coding 会话，不算。
 */
export function wantsNewAgentSession(text: string, profiles: ReadonlyArray<{ name: string; label: string }>): { profile?: string } | undefined {
  for (const match of text.matchAll(NEW_AGENT_CUE)) {
    const after = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 32);
    const head = normalizeKey(after);
    if (SESSION_NOUN.test(head)) continue;
    const profile = profileAtStart(after, profiles);
    if (profile !== undefined) return { profile };
    if (/^(换|用|让|找|叫)/.test(match[0]) && FRESH_TAIL.test(head.split(/[，。！？,.!?；;]/)[0] ?? '')) return {};
  }
  return undefined;
}

const NEW_SESSION_CUE = /新开|另开|重新开|再开一个|新建一个|新的会话|新会话|开个新的|换个新的|new\s*session|fresh\s*session/i;

export function wantsNewSession(text: string): boolean {
  return NEW_SESSION_CUE.test(text);
}

export interface SessionPickInput {
  text: string;
  sessions: readonly StoredSession[];
  workspaceId: string | undefined;
  /** 只续接这个 agent 的会话（缺省 = 不限：一个会话可以中途换 agent，coding 前台不按 agent 筛）。 */
  profile?: string;
  /** 只续接这个时间点之后还活跃过的会话。 */
  reuseSince: number;
}

/** 要续接的会话（undefined = 新开）。working / needs_you 的会话也可能被选中（调用方排队等它这轮跑完）。 */
export function pickSession(input: SessionPickInput): StoredSession | undefined {
  if (wantsNewSession(input.text)) return undefined;
  return input.sessions
    .filter((session) => session.status !== 'closed')
    .filter((session) => (session.workspaceId ?? undefined) === input.workspaceId)
    .filter((session) => input.profile === undefined || session.profile === input.profile)
    .filter((session) => session.updatedAt >= input.reuseSince)
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/** 会话标题：用户第一句话的前 32 字（压平空白）。 */
export function sessionTitle(request: string): string {
  const flat = request.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= 32 ? flat : `${chars.slice(0, 31).join('')}…`;
}
