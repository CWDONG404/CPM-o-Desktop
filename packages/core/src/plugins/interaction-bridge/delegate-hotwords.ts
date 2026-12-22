/**
 * 前台交给后台的 delegate_task 原话：交给委派路由器 / 大脑之前，按语音转写同一张专有名词纠错表（asr.hotwordCorrections）改一遍
 * （O5 把「cloud code」「CloudX」原样写进 message 时，后台照样认得是 Claude Code / Codex）。
 * - 改过就把改前的原话作为一条上下文附给后台（方便核对：表改错了大脑能看出来）；前台工具调用台账照存原始参数；
 * - 每次替换记一条流水账 interaction.hotword；
 * - 表没配过（asr 插件不在）用默认表；清空 = 不纠错。旁路纪律：出任何错都原样交出去。
 */
import type { LlmMessage } from '../brain';
import type { ConfigService } from '../../services/config';
import type { TraceLogService } from '../../services/trace-log';
import { correctHotwords, describeHotwordHits, type HotwordCorrection } from '../asr/hotwords';

export interface DelegationText {
  request: string;
  context?: LlmMessage[];
}

/** 改前原话那条上下文的开头（测试 / 排查时好认）。 */
export const DELEGATE_HOTWORD_NOTE_PREFIX = '【转写纠错】';

export function correctDelegationText(
  delegated: DelegationText,
  deps: { config?: ConfigService; traceLog?: TraceLogService; sessionId?: string; toolCallId: string },
): DelegationText {
  try {
    const entries = deps.config?.get<HotwordCorrection[] | undefined>('asr', 'hotwordCorrections', undefined);
    const result = correctHotwords(delegated.request, Array.isArray(entries) ? entries : undefined);
    if (result.hits.length === 0) return delegated;
    const summary = describeHotwordHits(result.hits);
    deps.traceLog?.append('interaction.hotword', `前台转交原话纠错：${summary}`, {
      ...(deps.sessionId !== undefined ? { sessionId: deps.sessionId } : {}),
      toolCallId: deps.toolCallId,
      hits: result.hits.map((hit) => ({ from: hit.from, matched: hit.matched, to: hit.to })),
      before: delegated.request,
      after: result.text,
    });
    const note: LlmMessage = {
      role: 'user',
      content: `${DELEGATE_HOTWORD_NOTE_PREFIX}前台交来的原话按专有名词纠错表改过：${summary}（多半是语音误听）。改前的原话：${delegated.request}`,
    };
    return { request: result.text, context: [...(delegated.context ?? []), note] };
  } catch {
    return delegated;
  }
}
