/**
 * 口头批准：子智能体的授权卡在满足全部条件时可以用语音答「可以 / 不行」——
 * ① 风险档 low / medium（high 只能点击：删除、push、越出工作区、改写配置…，见 agent-runner/voice-approval-risk.ts）；
 * ② 本会话此刻只有这一张授权卡待批（多张时说「可以」指代不明）；
 * ③ 口头批准只给单次允许（once），不给「本会话都允许」；
 * ④ 回答要短而明确（≤24 字）：夹带新要求的长句不当作批准，交给路由按追加处理。
 */
import type { AuthorizeDecision, UserPrompt } from '@cpmo/protocol';

const MAX_REPLY_CHARS = 24;
/** 去掉批准 / 拒绝词与语气词后还剩多少字就不算「纯答复」（夹带了别的要求）。 */
const MAX_LEFTOVER_CHARS = 3;

const DENY = /不行|不要|不可以|不允许|不同意|不批准|拒绝|不用了|算了|先别|别(这么|这样)?(做|动|改|跑|执行)|别$|停(下|止|一下)?|取消|\bno\b|\bnope\b|don'?t|\bdeny\b|\breject\b|\bstop\b/i;
const ALLOW = /^(嗯+|对|是的?|好+|好的|好吧|行+|可以|允许|同意|批准|准了|没问题|继续|执行|做吧|去吧|干吧|跑吧|来吧|ok|okay|yes|yep|sure|go\s*ahead|approve[d]?|allow)|可以|允许|同意|批准|没问题|继续吧|执行吧/i;
/** 纯答复里允许出现的词（长的在前，逐个剥掉后看剩余）。 */
const REPLY_WORDS = [
  '不可以', '不允许', '不同意', '不批准', '没问题', 'go ahead', '不用了', '这么做', '这样做',
  '不行', '不要', '拒绝', '算了', '先别', '停下', '停止', '一下', '取消', '可以', '允许', '同意', '批准', '准了', '继续', '执行',
  '好的', '好吧', '是的', '那就', '直接', '麻烦', '请', '别', '停', '好', '行', '对', '是',
  'okay', 'nope', "don't", 'dont', 'deny', 'reject', 'stop', 'yes', 'yep', 'sure', 'approved', 'approve', 'allow', 'ok', 'no',
  '嗯', '啊', '吧', '呢', '的', '了', '呀', '哈', '就', '你', '吗',
];

function plain(text: string): string {
  return text.normalize('NFKC').replace(/[\s,，。.!！?？~～、…]+/g, ' ').trim();
}

/** 剥掉答复词与语气词后剩下的字数（夹带别的要求时远大于 0）。 */
function leftoverChars(reply: string): number {
  let rest = reply.toLowerCase();
  for (const word of REPLY_WORDS) rest = rest.split(word).join('');
  return Array.from(rest.replace(/\s+/g, '')).length;
}

/** 授权卡能否口头批准（只看卡片本身与同会话队列）。 */
export function voiceApprovable(prompt: UserPrompt, queue: readonly UserPrompt[]): boolean {
  if (prompt.kind !== 'authorize') return false;
  if (prompt.risk !== 'low' && prompt.risk !== 'medium') return false;
  return queue.filter((item) => item.kind === 'authorize').length === 1;
}

/** 口头回答 → 授权决定（拿不准返回 undefined：不当作对授权的回答）。 */
export function voiceApprovalDecision(text: string): Extract<AuthorizeDecision, 'once' | 'deny'> | undefined {
  const reply = plain(text);
  if (reply === '' || Array.from(reply).length > MAX_REPLY_CHARS) return undefined;
  if (leftoverChars(reply) > MAX_LEFTOVER_CHARS) return undefined;
  if (DENY.test(reply)) return 'deny';
  if (ALLOW.test(reply)) return 'once';
  return undefined;
}

/**
 * 口头批准的判定依据：先看用户在卡片出现之后自己说的最近一句（ASR 定稿），拿不准再看 O5 转给后台的 message。
 * O5 转述常是「已获授权，请继续读取日志并分析…」这类长句，只看它会把用户明明白白的「可以」当成追加。
 */
export function spokenApprovalDecision(userSaid: readonly string[], relayed: string): Extract<AuthorizeDecision, 'once' | 'deny'> | undefined {
  const latest = userSaid[userSaid.length - 1];
  return (latest !== undefined ? voiceApprovalDecision(latest) : undefined) ?? voiceApprovalDecision(relayed);
}

/** 路由判定看到的「问题」：把授权卡说成一个是非问句（规则引擎据此认「可以 / 不行」为回答）。 */
export function approvalQuestion(action: string): { question: string; options: string[] } {
  const subject = action.replace(/[。.？?]+$/, '');
  return { question: `${subject}，允许吗？`, options: ['允许', '拒绝'] };
}
