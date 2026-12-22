/**
 * text 策略：用后台模型把冻结窗口的时间线整理成结构化记忆（总览 / 事件 / 偏好 / 承诺 / 未完结话题）。
 * 调用经 brain.completeOnce（不走 ReAct、不进任务列表）；JSON 围栏剥离后解析，失败重试一次，再失败抛错
 * （编排层据此降级 recent）。事件超上限按序分桶相邻合并（dev_mem av_summarizer:985-1017）。
 */
import { z } from 'zod';
import type { CompleteOnceOptions, LlmMessage } from '../../brain';
import { extractJson } from '../../brain/complete-once';
import { COMPRESS_MAX_TOKENS, COMPRESS_RETRIES, COMPRESS_TEMPERATURE, COMPRESS_TIMEOUT_MS, MEMORY_LIST_MAX_CHARS } from '../constants';
import { COMPRESS_SYSTEM_PROMPT, buildCompressUserPrompt } from '../prompts';
import { clip, parseRelative } from '../text-estimate';
import { renderTimelineText } from '../timeline';
import type { CompressInput, CompressOutput, MemoryEvent, MemoryStrategy, StructuredMemory } from './types';

const MERGED_TITLE_MAX_CHARS = 30;

const stringList = z
  .array(z.unknown())
  .optional()
  .transform((items) => uniqueStrings((items ?? []).filter((item): item is string => typeof item === 'string')));

const compressOutputSchema = z.object({
  summary: z.string().optional(),
  events: z
    .array(
      z.object({
        title: z.string().optional(),
        content: z.string().optional(),
        time: z.string().optional(),
        quotes: stringList,
      }),
    )
    .optional(),
  preferences: stringList,
  commitments: stringList,
  open_topics: stringList,
});

export function uniqueStrings(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const text = clip(raw, MEMORY_LIST_MAX_CHARS);
    if (text === '' || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** `MM:SS-MM:SS`（分隔符容忍 - – ~ 至）→ 秒区间；解析不了用窗口边界；越界夹回窗口。 */
export function parseEventTime(text: string | undefined, fromSec: number, toSec: number): { startSec: number; endSec: number } {
  const parts = (text ?? '').split(/\s*(?:-|–|—|~|至)\s*/).filter((part) => part !== '');
  const start = parts[0] !== undefined ? parseRelative(parts[0]) : undefined;
  const end = parts[1] !== undefined ? parseRelative(parts[1]) : start;
  const clamp = (value: number): number => Math.min(toSec, Math.max(fromSec, value));
  const startSec = clamp(start ?? fromSec);
  const endSec = clamp(end ?? toSec);
  return startSec <= endSec ? { startSec, endSec } : { startSec: endSec, endSec: startSec };
}

/** 事件超上限：按序均分成 maxEvents 桶，桶内相邻合并（标题串联或「等 N 项」，内容分号相接，时间取并，原话去重）。 */
export function mergeAdjacentEvents(events: MemoryEvent[], maxEvents: number): MemoryEvent[] {
  if (maxEvents <= 0 || events.length <= maxEvents) return events;
  const base = Math.floor(events.length / maxEvents);
  const extra = events.length % maxEvents;
  const merged: MemoryEvent[] = [];
  let cursor = 0;
  for (let bucket = 0; bucket < maxEvents; bucket += 1) {
    const size = base + (bucket < extra ? 1 : 0);
    const group = events.slice(cursor, cursor + size);
    cursor += size;
    const first = group[0];
    if (first === undefined) continue;
    if (group.length === 1) {
      merged.push(first);
      continue;
    }
    const joinedTitle = group.map((event) => event.title).join('、');
    merged.push({
      id: first.id,
      generation: first.generation,
      title: joinedTitle.length <= MERGED_TITLE_MAX_CHARS ? joinedTitle : `${first.title}等${group.length}项`,
      content: group.map((event) => event.content).join('；'),
      startSec: Math.min(...group.map((event) => event.startSec)),
      endSec: Math.max(...group.map((event) => event.endSec)),
      quotes: uniqueStrings(group.flatMap((event) => event.quotes)),
    });
  }
  return merged;
}

/** 模型原文 → 结构化记忆（围栏剥离、字段宽容、时间夹回窗口、事件合并）。坏 JSON 抛错。 */
export function parseCompressOutput(
  raw: string,
  context: { generation: number; windowFromSec: number; windowToSec: number; maxEvents: number },
): StructuredMemory {
  const parsed = compressOutputSchema.parse(extractJson(raw));
  const events: MemoryEvent[] = [];
  for (const item of parsed.events ?? []) {
    const title = clip(item.title ?? '', MEMORY_LIST_MAX_CHARS);
    const content = (item.content ?? '').replace(/\s+/g, ' ').trim();
    if (title === '' && content === '') continue;
    const { startSec, endSec } = parseEventTime(item.time, context.windowFromSec, context.windowToSec);
    events.push({
      id: `g${context.generation}-e${events.length + 1}`,
      generation: context.generation,
      title: title === '' ? content.slice(0, 12) : title,
      content,
      startSec,
      endSec,
      quotes: item.quotes,
    });
  }
  events.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
  return {
    summary: (parsed.summary ?? '').replace(/\s+/g, ' ').trim(),
    events: mergeAdjacentEvents(events, context.maxEvents),
    preferences: parsed.preferences,
    commitments: parsed.commitments,
    openTopics: parsed.open_topics,
  };
}

export interface TextStrategyDeps {
  /** brain.completeOnce 的转调（测试注入替身）。 */
  complete: (messages: LlmMessage[], options: CompleteOnceOptions) => Promise<string>;
  /** 压缩模型覆盖项（rotation.compressModel / compressEndpoint / compressApiKey；留空沿用后台模型）。 */
  overrides: () => { model: string; endpoint: string; apiKey: string };
  /** 实际使用的模型名（切换记录用）。 */
  modelLabel: () => string;
}

export class TextStrategy implements MemoryStrategy {
  readonly name = 'text' as const;

  constructor(private readonly deps: TextStrategyDeps) {}

  async compress(input: CompressInput): Promise<CompressOutput> {
    const windowFromSec = Math.max(0, (input.windowFromTs - input.startedAt) / 1_000);
    const windowToSec = Math.max(windowFromSec, (input.windowToTs - input.startedAt) / 1_000);
    const messages: LlmMessage[] = [
      { role: 'system', content: COMPRESS_SYSTEM_PROMPT },
      {
        role: 'user',
        content: buildCompressUserPrompt({
          windowFromSec,
          windowToSec,
          trigger: input.trigger,
          ...(input.previous !== undefined ? { previous: input.previous } : {}),
          timelineText: renderTimelineText(input.timeline.lines, input.startedAt),
          maxEvents: input.maxEvents,
        }),
      },
    ];
    const overrides = this.deps.overrides();
    const options: CompleteOnceOptions = {
      temperature: COMPRESS_TEMPERATURE,
      maxTokens: COMPRESS_MAX_TOKENS,
      timeoutMs: COMPRESS_TIMEOUT_MS,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
      ...(overrides.model.trim() !== '' ? { model: overrides.model.trim() } : {}),
      ...(overrides.endpoint.trim() !== '' ? { endpoint: overrides.endpoint.trim() } : {}),
      ...(overrides.apiKey.trim() !== '' ? { apiKey: overrides.apiKey.trim() } : {}),
    };
    const aborted = (): boolean => input.signal?.aborted === true;
    let lastError: unknown;
    for (let attempt = 0; attempt <= COMPRESS_RETRIES; attempt += 1) {
      if (aborted()) throw new Error('压缩已取消');
      try {
        const raw = await this.deps.complete(messages, options);
        const memory = parseCompressOutput(raw, { generation: input.generation, windowFromSec, windowToSec, maxEvents: input.maxEvents });
        return { memory, model: this.deps.modelLabel() };
      } catch (error) {
        lastError = error;
        if (aborted()) break;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }
}
