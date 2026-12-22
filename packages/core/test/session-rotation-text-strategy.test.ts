/**
 * 会话切换 · text 策略：prompt 组装、JSON 围栏剥离与宽容解析、时间夹回窗口、事件超上限相邻合并、失败重试一次、再失败抛错、
 * 压缩模型覆盖项只在非空时下发。
 */
import { describe, expect, it } from 'vitest';
import type { CompleteOnceOptions, LlmMessage } from '../src/plugins/brain';
import { COMPRESS_SYSTEM_PROMPT } from '../src/plugins/session-rotation/prompts';
import { TextStrategy, mergeAdjacentEvents, parseCompressOutput, parseEventTime } from '../src/plugins/session-rotation/strategies/text';
import type { CompressInput, MemoryEvent } from '../src/plugins/session-rotation/strategies/types';

const STARTED_AT = 1_700_000_000_000;

const SAMPLE_JSON = JSON.stringify({
  summary: '用户想周六去杭州，助手查了天气。',
  events: [
    { title: '用户提出出行', content: '用户：周六想去杭州', time: '00:10-00:40', quotes: ['周六去杭州'] },
    { title: '模型回复天气', content: '模型回复：多云转晴', time: '01:00-01:20' },
    { title: '越界事件', content: '时间在窗口外', time: '09:00-09:30' },
  ],
  preferences: ['靠窗', '靠窗'],
  commitments: ['提醒出发'],
  open_topics: [],
});

function input(over: Partial<CompressInput> = {}): CompressInput {
  return {
    sessionId: 'sess_1',
    generation: 1,
    startedAt: STARTED_AT,
    windowFromTs: STARTED_AT,
    windowToTs: STARTED_AT + 300_000,
    timeline: {
      lines: [
        { ts: STARTED_AT + 10_000, kind: 'user_speech', text: '周六想去杭州' },
        { ts: STARTED_AT + 60_000, kind: 'assistant', text: '杭州周六多云转晴' },
      ],
      userLines: 1,
      lastTranscriptId: 2,
    },
    trigger: 'ratio',
    maxEvents: 8,
    ...over,
  };
}

function strategy(script: Array<string | Error>, overrides = { model: '', endpoint: '', apiKey: '' }) {
  const calls: Array<{ messages: LlmMessage[]; options: CompleteOnceOptions }> = [];
  const text = new TextStrategy({
    complete: async (messages, options) => {
      calls.push({ messages, options });
      const next = script.shift();
      if (next === undefined) throw new Error('脚本用尽');
      if (next instanceof Error) throw next;
      return next;
    },
    overrides: () => overrides,
    modelLabel: () => 'qwen-test',
  });
  return { text, calls };
}

describe('text 策略 · 解析', () => {
  it('围栏剥离、重复项去重、越界时间夹回窗口、事件按时间排序、事件 id 带代次', () => {
    const memory = parseCompressOutput(`\`\`\`json\n${SAMPLE_JSON}\n\`\`\``, { generation: 2, windowFromSec: 0, windowToSec: 300, maxEvents: 8 });
    expect(memory.summary).toBe('用户想周六去杭州，助手查了天气。');
    expect(memory.events.map((event) => event.id)).toEqual(['g2-e1', 'g2-e2', 'g2-e3']);
    expect(memory.events[0]).toMatchObject({ startSec: 10, endSec: 40, quotes: ['周六去杭州'] });
    expect(memory.events[2]).toMatchObject({ startSec: 300, endSec: 300 });
    expect(memory.preferences).toEqual(['靠窗']);
    expect(memory.commitments).toEqual(['提醒出发']);
    expect(memory.openTopics).toEqual([]);
  });

  it('缺字段宽容：没有 events / 列表时为空；坏 JSON 抛错', () => {
    const memory = parseCompressOutput('{"summary":"只有总览"}', { generation: 1, windowFromSec: 0, windowToSec: 10, maxEvents: 3 });
    expect(memory).toEqual({ summary: '只有总览', events: [], preferences: [], commitments: [], openTopics: [] });
    expect(() => parseCompressOutput('这不是 JSON', { generation: 1, windowFromSec: 0, windowToSec: 10, maxEvents: 3 })).toThrow();
  });

  it('时间区间：多种分隔符、单端、倒置、解析失败回落窗口', () => {
    expect(parseEventTime('05:10-07:30', 0, 600)).toEqual({ startSec: 310, endSec: 450 });
    expect(parseEventTime('05:10 ~ 07:30', 0, 600)).toEqual({ startSec: 310, endSec: 450 });
    expect(parseEventTime('05:10', 0, 600)).toEqual({ startSec: 310, endSec: 310 });
    expect(parseEventTime('07:30-05:10', 0, 600)).toEqual({ startSec: 310, endSec: 450 });
    expect(parseEventTime(undefined, 100, 600)).toEqual({ startSec: 100, endSec: 600 });
  });

  it('事件超上限：按序分桶相邻合并（标题串联 / 内容分号相接 / 时间取并 / 原话去重）', () => {
    const events: MemoryEvent[] = Array.from({ length: 6 }, (_, index) => ({
      id: `g1-e${index + 1}`,
      generation: 1,
      title: `事${index + 1}`,
      content: `内容${index + 1}`,
      startSec: index * 10,
      endSec: index * 10 + 5,
      quotes: index % 2 === 0 ? ['同一句'] : [],
    }));
    const merged = mergeAdjacentEvents(events, 3);
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({ id: 'g1-e1', title: '事1、事2', content: '内容1；内容2', startSec: 0, endSec: 15, quotes: ['同一句'] });
    expect(merged[2]).toMatchObject({ title: '事5、事6', startSec: 40, endSec: 55 });
    expect(mergeAdjacentEvents(events, 8)).toBe(events);
    const long = events.map((event) => ({ ...event, title: '很长很长很长很长很长的标题' }));
    expect(mergeAdjacentEvents(long, 2)[0]?.title).toBe('很长很长很长很长很长的标题等3项');
  });
});

describe('text 策略 · 调用', () => {
  it('prompt：系统提示固定；用户提示带窗口、触发原因、时间线编号行与事件上限；参数 temperature 0.2 / 1500 / 60s；空覆盖不下发', async () => {
    const { text, calls } = strategy([SAMPLE_JSON]);
    const output = await text.compress(input());
    expect(output.model).toBe('qwen-test');
    expect(output.memory?.events).toHaveLength(3);
    expect(calls).toHaveLength(1);
    const [system, user] = calls[0]!.messages;
    expect(system).toEqual({ role: 'system', content: COMPRESS_SYSTEM_PROMPT });
    expect(user?.content).toContain('时间窗口（会话内相对时间）：00:00 - 05:00');
    expect(user?.content).toContain('触发原因：语音模型上下文接近上限，常规切换');
    expect(user?.content).toContain('1. [00:10][用户语音转写] 周六想去杭州');
    expect(user?.content).toContain('2. [01:00][模型回复] 杭州周六多云转晴');
    expect(user?.content).toContain('事件数量上限 8 个');
    expect(user?.content).toContain('更早的记忆（已整理，供合并去重，不要重复输出其中已有事件）：\n无');
    expect(calls[0]!.options).toEqual({ temperature: 0.2, maxTokens: 1_500, timeoutMs: 60_000, signal: undefined });
  });

  it('上一代记忆进 prompt 供合并去重；压缩模型覆盖项非空时下发', async () => {
    const { text, calls } = strategy([SAMPLE_JSON], { model: 'deepseek-x', endpoint: 'http://llm.test/v1', apiKey: 'k' });
    await text.compress(
      input({
        previous: { summary: '旧总览', events: [{ id: 'g1-e1', generation: 1, title: '旧事', content: '旧内容', startSec: 5, endSec: 9, quotes: [] }], preferences: ['靠窗'], commitments: [], openTopics: [] },
      }),
    );
    expect(calls[0]!.messages[1]?.content).toContain('总览：旧总览\n【00:05-00:09】旧事：旧内容\n用户偏好：靠窗');
    expect(calls[0]!.options).toMatchObject({ model: 'deepseek-x', endpoint: 'http://llm.test/v1', apiKey: 'k' });
  });

  it('失败重试一次（调用报错或 JSON 坏掉都算），再失败抛出最后的错误；已取消不调用', async () => {
    const retried = strategy([new Error('503'), SAMPLE_JSON]);
    await expect(retried.text.compress(input())).resolves.toMatchObject({ model: 'qwen-test' });
    expect(retried.calls).toHaveLength(2);
    const badJson = strategy(['不是 JSON', SAMPLE_JSON]);
    await expect(badJson.text.compress(input())).resolves.toBeDefined();
    expect(badJson.calls).toHaveLength(2);
    const failed = strategy([new Error('一'), new Error('二')]);
    await expect(failed.text.compress(input())).rejects.toThrow('二');
    expect(failed.calls).toHaveLength(2);
    const aborted = strategy([SAMPLE_JSON]);
    const controller = new AbortController();
    controller.abort();
    await expect(aborted.text.compress(input({ signal: controller.signal }))).rejects.toThrow('压缩已取消');
    expect(aborted.calls).toHaveLength(0);
  });
});
