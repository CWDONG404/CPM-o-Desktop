/**
 * 多管道结论路由（照 Go 版服务端 delegate/reply.go 翻译）。
 *
 * 背景（上游真机实测）：O5 协议要求 input.tool_result 的 tool_call_id 必须挂在模型已下发
 * 的 response.tool_call 上——无主 tool_result 立刻 session.closed。因此后台想对语音模型
 * 说话，唯一合法挂钩是"仍未闭合的前台 delegate_task 调用"。一个后台任务可同时挂多个
 * 这样的调用（用户在后台跑的时候追加/换题），每个 tool_call_id 是一条回传管道（pipe）。
 *
 * 路由规则（后台模型正文里的标记决定）：
 * - 正文含【回复:tool_call_id】段落 → 按标记分发给对应管道（全/半角冒号均可）；
 * - 无标记 → 整段结论写给**最新**管道；
 * - 其余未被路由的管道 → 调用方回填无事实的【忽略】ACK 闭合（前台提示词约定静默不念）。
 * 标记绝不进口播文本（stripReplyMarkers）。
 */
import type { BrainFrontPipe, BrainPipeReply } from '@cpmo/protocol';

/** 【回复:id】标记（冒号全/半角；id 允许字母数字 _ - . ）。 */
const REPLY_MARKER = /【回复[:：]\s*([A-Za-z0-9_.-]+)\s*】/g;

/** 结论里出现的半截标记（流式扣留用：不让"【回复:call_1"这种半个标记被念出）。 */
export const INCOMPLETE_REPLY_MARKER = /【(回复([:：][^】]*)?)?$/;

/** 未被路由的旧管道的无事实 ACK（前台提示词约定：收到即静默闭合，不念）。 */
export const PIPE_IGNORE_ACK = '【忽略】';

export interface RoutedReplies {
  /** 每管道一段口播文本（只含被路由到的管道）。 */
  replies: BrainPipeReply[];
  /** 未被路由的管道（调用方回填 PIPE_IGNORE_ACK 闭合）。 */
  leftovers: BrainFrontPipe[];
}

/** 去掉全部路由标记（口播文本纪律：标记是给服务端看的，绝不进语音）。 */
export function stripReplyMarkers(text: string): string {
  return text.replace(REPLY_MARKER, '').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 把后台结论路由到未闭合管道。
 * - pipes 为空：无处可回（调用方按旧路径处理），replies 空、leftovers 空；
 * - 标记指向不存在的 id：该段并入"默认目标"（最新管道）而非丢弃——宁可多说不可静默丢。
 */
export function routeReplies(text: string, pipes: readonly BrainFrontPipe[]): RoutedReplies {
  if (pipes.length === 0) return { replies: [], leftovers: [] };
  const latest = pipes[pipes.length - 1]!;
  const known = new Set(pipes.map((pipe) => pipe.toolCallId));
  const segments = splitByMarkers(text);
  const byId = new Map<string, string[]>();
  const push = (id: string, chunk: string): void => {
    const trimmed = chunk.trim();
    if (trimmed === '') return;
    const list = byId.get(id) ?? [];
    list.push(trimmed);
    byId.set(id, list);
  };
  for (const segment of segments) {
    const target = segment.id !== undefined && known.has(segment.id) ? segment.id : latest.toolCallId;
    push(target, segment.text);
  }
  // 无任何有效内容（纯标记/空白）：给最新管道一个空串占位，调用方仍会闭合它
  if (byId.size === 0) byId.set(latest.toolCallId, ['']);
  const replies: BrainPipeReply[] = [];
  const leftovers: BrainFrontPipe[] = [];
  for (const pipe of pipes) {
    const parts = byId.get(pipe.toolCallId);
    if (parts !== undefined) replies.push({ toolCallId: pipe.toolCallId, text: parts.join('\n') });
    else leftovers.push(pipe);
  }
  return { replies, leftovers };
}

/** 按标记切段：标记之前的前导文本无 id（走默认目标）。 */
function splitByMarkers(text: string): Array<{ id?: string; text: string }> {
  const out: Array<{ id?: string; text: string }> = [];
  let lastIndex = 0;
  let currentId: string | undefined;
  REPLY_MARKER.lastIndex = 0;
  for (let match = REPLY_MARKER.exec(text); match !== null; match = REPLY_MARKER.exec(text)) {
    out.push({ ...(currentId !== undefined ? { id: currentId } : {}), text: text.slice(lastIndex, match.index) });
    currentId = match[1];
    lastIndex = match.index + match[0].length;
  }
  out.push({ ...(currentId !== undefined ? { id: currentId } : {}), text: text.slice(lastIndex) });
  return out;
}

/**
 * 【前台未闭合】名单（每轮模型请求前临时拼进本次请求、不写任务历史）：
 * 教后台模型当前有哪些前台调用在等答案，以及路由约定。
 */
export function buildPipeRoster(pipes: readonly BrainFrontPipe[]): string {
  if (pipes.length <= 1) return ''; // 单管道无需路由说明（结论自然回最新=唯一管道）
  const lines = pipes.map((pipe, index) => `${index + 1}. id=${pipe.toolCallId}：「${pipe.message}」`);
  return (
    '【前台未闭合】当前有多个前台调用在等你的答案：\n' +
    lines.join('\n') +
    '\n路由约定：若它们是同一件事，直接写一段结论（默认回给最新一条，其余自动闭合）；' +
    '若要分别回答，用「【回复:id】」开头分段，每段只写该 id 要听的结论；不要念出 id 或标记本身。'
  );
}
