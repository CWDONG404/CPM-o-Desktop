/**
 * 子智能体档位的口语说法与语音误听对照（单一来源）：
 * - 大脑工具 agent_status 的描述照它列别名，profile 参数也认这些说法（resolveAgentProfileAlias）；
 * - asr.hotwordCorrections 的默认表取其中的 hotwords——只收**明确的多词组合或专有误听**：不收单独的 cloud / code，
 *   也不收真实英文词（codecs = 编解码器复数）和常见人名译名（「克劳德」：克劳德·莫奈），这些只留给大脑结合上下文判断。
 */

export interface AgentProfileAlias {
  /** 档位名（run_agent 的 profile）。 */
  profile: string;
  /** 展示名（纠错后的写法）。 */
  label: string;
  /** 口语 / 误听说法（工具描述与 profile 参数识别用）。 */
  aliases: readonly string[];
  /** 进语音转写纠错默认表的子集。 */
  hotwords: readonly string[];
}

export const AGENT_PROFILE_ALIASES: readonly AgentProfileAlias[] = [
  {
    profile: 'claude',
    label: 'Claude Code',
    aliases: ['cloud code', 'CloudCode', 'claude code', '克劳德', '克劳德扣的'],
    hotwords: ['cloud code', 'CloudCode', '克劳德扣的'],
  },
  {
    profile: 'codex',
    label: 'Codex',
    aliases: ['CloudX', 'code X', 'codecs', '扣得克斯', '寇德克斯'],
    hotwords: ['CloudX', 'code X', '扣得克斯', '寇德克斯'],
  },
  { profile: 'opencode', label: 'OpenCode', aliases: ['open code'], hotwords: ['open code'] },
  { profile: 'openhands', label: 'OpenHands', aliases: ['open hands'], hotwords: ['open hands'] },
  { profile: 'grok', label: 'Grok', aliases: ['格罗克'], hotwords: ['格罗克'] },
  { profile: 'dsh', label: 'DeepSeek Harness', aliases: ['deepseek', 'deep seek', 'deepseek harness', '深度求索'], hotwords: ['deep seek'] },
];

/** 比较用的规整形：小写、去掉空白与常见标点（「Claude Code」「claude-code」「cloudcode」同形）。 */
function aliasKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_.·・,，。:：'"“”‘’()（）]+/g, '');
}

/**
 * 口语说法 → 档位名：先按档位名 / 展示名 / 别名精确比（规整后）；认不出返回 undefined。
 * known = 当前存在的档位（含自定义档位，按名字直接认）。
 */
export function resolveAgentProfileAlias(input: string, known: ReadonlyArray<{ name: string; label?: string }>): string | undefined {
  const key = aliasKey(input);
  if (key === '') return undefined;
  for (const profile of known) {
    if (aliasKey(profile.name) === key || (profile.label !== undefined && aliasKey(profile.label) === key)) return profile.name;
  }
  for (const entry of AGENT_PROFILE_ALIASES) {
    if (aliasKey(entry.label) === key || entry.aliases.some((alias) => aliasKey(alias) === key)) {
      return known.some((profile) => profile.name === entry.profile) || known.length === 0 ? entry.profile : undefined;
    }
  }
  return undefined;
}

/** 工具描述里的一句别名对照（「cloud code / CloudCode / … → Claude Code（claude）；…」）。 */
export function agentAliasDescription(): string {
  return AGENT_PROFILE_ALIASES.map((entry) => `${entry.aliases.join(' / ')} → ${entry.label}（${entry.profile}）`).join('；');
}
