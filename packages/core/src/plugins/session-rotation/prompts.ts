/**
 * 压缩 prompt（§4.2；译自 mf-duplexDemo dev_mem av_summarizer.py:422-480，改造：无媒体、加原话字段、
 * 事件上限按预算、加偏好 / 承诺 / 未完结话题）。只喂会话文本记录，不编造。
 */
import type { RotationTrigger } from '@cpmo/protocol';
import type { StructuredMemory } from './strategies/types';
import { formatRelative } from './text-estimate';

export const COMPRESS_SYSTEM_PROMPT = '你是对话记忆整理器。只根据给定的会话文本记录输出 JSON，不编造。';

const TRIGGER_REASONS: Record<RotationTrigger, string> = {
  ratio: '语音模型上下文接近上限，常规切换',
  force: '语音模型上下文即将写满，强制切换',
  manual: '手动触发（诊断）',
  media: '用户中途启用视频，换一代带画面的连接',
};

export interface CompressPromptInput {
  windowFromSec: number;
  windowToSec: number;
  trigger: RotationTrigger;
  previous?: StructuredMemory;
  /** §4.1 文本时间线块。 */
  timelineText: string;
  maxEvents: number;
}

/** 上一代记忆的紧凑文本（供合并去重，不是注入格式）。 */
export function renderPreviousMemory(previous: StructuredMemory | undefined): string {
  if (previous === undefined) return '无';
  const lines = [`总览：${previous.summary}`];
  for (const event of previous.events) {
    lines.push(`【${formatRelative(event.startSec)}-${formatRelative(event.endSec)}】${event.title}：${event.content}`);
  }
  if (previous.preferences.length > 0) lines.push(`用户偏好：${previous.preferences.join('；')}`);
  if (previous.commitments.length > 0) lines.push(`承诺/待办：${previous.commitments.join('；')}`);
  if (previous.openTopics.length > 0) lines.push(`未完结话题：${previous.openTopics.join('；')}`);
  return lines.join('\n');
}

export function buildCompressUserPrompt(input: CompressPromptInput): string {
  const from = formatRelative(input.windowFromSec);
  const to = formatRelative(input.windowToSec);
  return [
    '请根据下面的会话文本记录（用户语音转写 / 模型回复 / 工具调用与结果 / 后台任务结论，已按相对时间排序），总结该时间段内发生的一系列事件，并整理用户偏好、承诺与未完结话题。',
    '',
    `时间窗口（会话内相对时间）：${from} - ${to}`,
    `触发原因：${TRIGGER_REASONS[input.trigger]}`,
    '更早的记忆（已整理，供合并去重，不要重复输出其中已有事件）：',
    renderPreviousMemory(input.previous),
    '',
    '会话文本记录：',
    input.timelineText === '' ? '（空）' : input.timelineText,
    '',
    '请输出 JSON，格式严格如下：',
    '{',
    '  "summary": "整段窗口的一句话总览",',
    '  "events": [{"title": "事件标题", "content": "事件内容，包含关键事实", "time": "MM:SS-MM:SS", "quotes": ["与数字、名字、时间、承诺有关的用户原话片段"]}],',
    '  "preferences": ["用户偏好或要求"],',
    '  "commitments": ["模型答应过/用户要求之后做的事"],',
    '  "open_topics": ["提到但没有结束的话题"]',
    '}',
    '',
    '要求：',
    '1. events 按时间顺序排列，time 必须落在窗口范围内；',
    '2. 用户侧内容只写转写里能支持的事实；模型侧只写 [模型回复] 里有的内容；工具/后台任务只写记录里有的内容，不要编造；',
    '3. 数字、名字、时间、地点、承诺按原话抄录到 quotes，不要改写；',
    '4. 涉及模型回复的事件在 title 或 content 中标注「模型回复」，用户的标注「用户」，工具的标注「工具」；',
    '5. 只返回 JSON，不要附加解释；',
    `6. 事件数量上限 ${input.maxEvents} 个：把连续的细碎内容合并成更高层的事件，只保留对后续对话有意义的关键节点。`,
  ].join('\n');
}
