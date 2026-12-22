/**
 * 照片与语音进入前台记忆：
 * - 语音识别行记下录音段 id（meta.utteranceIds），照片描述行（source=vision，meta.photoId）；
 * - 压缩提交时按事件 sources 推导 media 引用（不信模型输出），更新保留旧引用；
 * - 检索结果带 media；后台 search_memory 同时检索对话事件；
 * - 事件向量用搜索中心当前生效的向量模型（本机或远端），不再只认远端 API Key；
 * - 看图描述复用任务模型配置，按模型名分流 OpenAI / Anthropic 图像格式，失败只回已知错误码。
 */
import { Context } from 'cordis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForegroundMemoryChanges } from '@cpmo/protocol';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenter from '../src/plugins/config-center';
import * as transcript from '../src/plugins/session-transcript';
import * as foreground from '../src/plugins/foreground-memory';
import * as memoryPlugin from '../src/plugins/memory';
import * as searchPlugin from '../src/plugins/search';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient } from '../src/plugins/brain';
import { TranscriptAggregator, type TranscriptRowDraft } from '../src/plugins/session-transcript/aggregator';
import { HttpPhotoDescriber, PHOTO_CAPTION_MAX_BYTES, PHOTO_CAPTION_MAX_CHARS, clampCaption } from '../src/plugins/foreground-memory/media-caption';
import type { CompactInput, PhotoDescriber, TextCompressor } from '../src/plugins/foreground-memory';
import type { EmbeddingClient } from '../src/services/embedding';

const contexts: Context[] = [];
beforeEach(() => vi.stubEnv('EMBEDDING_API_KEY', ''));
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  vi.unstubAllEnvs();
});

class SilentLlm implements LlmClient {
  async chat(): Promise<LlmChatResponse> {
    return { content: '', toolCalls: [] };
  }
}

async function setup(options: { compressor?: TextCompressor; describer?: PhotoDescriber; brain?: boolean; searchEmbedder?: EmbeddingClient } = {}) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: ':memory:' });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenter);
  ctx.plugin(transcript);
  ctx.plugin(foreground, { compressor: options.compressor, describer: options.describer, autoStart: false });
  if (options.searchEmbedder !== undefined) ctx.plugin(searchPlugin, { embedder: options.searchEmbedder });
  if (options.brain || options.searchEmbedder !== undefined) ctx.plugin(memoryPlugin);
  if (options.brain) {
    if (options.searchEmbedder === undefined) ctx.plugin(searchPlugin);
    ctx.plugin(brainPlugin, { llm: new SilentLlm() });
  }
  await ctx.start();
  contexts.push(ctx);
  ctx.sqlite.db.prepare('INSERT INTO sessions (id, created_at, updated_at) VALUES (?, 0, 0)').run('s1');
  ctx.foregroundMemory.startSession('s1', 'default');
  return ctx;
}

function utterance(ctx: Context, id: string, text: string, startedAt: number): void {
  ctx.sqlite.db.prepare(`INSERT INTO utterances (id, session_id, role, started_at, text, text_source, created_at)
    VALUES (?, 's1', 'user', ?, ?, 'asr', 0)`).run(id, startedAt, text);
}

function asr(ctx: Context, text: string): void {
  ctx.sessionTranscript.observe('s1', { type: 'transcript.delta', role: 'user', source: 'asr', text });
}

function rows(ctx: Context) {
  return ctx.sessionTranscript.list('s1');
}

/** 一个事件引用本批全部记录；extra 用来模拟模型乱填 media。 */
function reply(input: CompactInput, title: string, extra: Record<string, unknown> = {}): ForegroundMemoryChanges {
  return { schemaVersion: 1, summary: `${title}总览`, events: [{
    id: input.history.at(-1)?.eventIds[0] ?? null, kind: 'episode', title, summary: `${title}摘要`,
    status: 'open', time: null, participants: ['用户'], legacySource: false,
    sources: input.records.map((r) => ({ recordId: r.id, start: r.offset, end: r.offset + r.text.length })),
    ...extra,
  } as ForegroundMemoryChanges['events'][number]] };
}

describe('转写行携带多模态素材引用', () => {
  it('语音识别合并行记下每个录音段 id（去重），键入文字不带', () => {
    const sunk: TranscriptRowDraft[] = [];
    const aggregator = new TranscriptAggregator({ sink: (row) => sunk.push(row), now: () => 1000 });
    aggregator.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '明天', utteranceId: 'utt_a' });
    aggregator.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '去杭州', utteranceId: 'utt_b' });
    aggregator.observe({ type: 'transcript.delta', role: 'user', source: 'asr', text: '。', utteranceId: 'utt_b' });
    aggregator.observe({ type: 'transcript.delta', role: 'user', source: 'typed', text: '打字' });
    expect(sunk[0]).toMatchObject({ source: 'asr', text: '明天去杭州。', meta: { utteranceIds: ['utt_a', 'utt_b'] } });
    expect(sunk[1]?.meta).toBeUndefined();
  });

  it('插件按识别文本找回录音段，把 id 写进转写行 meta', async () => {
    const ctx = await setup();
    utterance(ctx, 'utt_1', '车票订好了', 500);
    asr(ctx, '车票订好了');
    ctx.sessionTranscript.flush('s1');
    expect(rows(ctx)[0]).toMatchObject({ source: 'asr', ts: 500, meta: { utteranceIds: ['utt_1'] } });
  });

  it('照片描述行：source=vision、role=system、meta.photoId；会话已删除则不落孤儿行', async () => {
    const ctx = await setup();
    ctx.sessionTranscript.appendVision('s1', { ts: 42, text: '【照片】一张火车票', meta: { photoId: 'ph_1' } });
    ctx.sessionTranscript.appendVision('gone', { ts: 43, text: '【照片】x', meta: { photoId: 'ph_2' } });
    ctx.sessionTranscript.appendVision('s1', { ts: 44, text: '  ', meta: { photoId: 'ph_3' } });
    expect(rows(ctx)).toHaveLength(1);
    expect(rows(ctx)[0]).toMatchObject({ role: 'system', source: 'vision', ts: 42, text: '【照片】一张火车票', meta: { photoId: 'ph_1' } });
    expect(ctx.sessionTranscript.list('gone')).toEqual([]);
  });
});

describe('对话事件向量检索', () => {
  it('对话事件与后台事件同表，用搜索中心当前生效的向量模型补向量：字面不重合也能召回', async () => {
    const embedder: EmbeddingClient = {
      embed: async (texts) => texts.map((text) => {
        const vector = new Float32Array(4);
        vector[/咖啡|拿铁/.test(text) ? 0 : 1] = 1;
        return vector;
      }),
    };
    const ctx = await setup({ searchEmbedder: embedder, compressor: { compress: async (input) => reply(input, '早上点了拿铁') } });
    asr(ctx, '我要一杯热的');
    ctx.sessionTranscript.flush('s1');
    await ctx.foregroundMemory.flushForHandoff('s1', 'default');
    await ctx.memory.flushEventVectors();
    const result = await ctx.foregroundMemory.retrieve('咖啡', 'default');
    expect(result.mode).toBe('hybrid');
    expect(result.events.map((event) => event.title)).toEqual(['早上点了拿铁']);
  });
});

describe('事件关联照片与录音段', () => {
  it('按 sources 推导 media、忽略模型填写的 media，更新时保留旧引用；检索结果带 media，摘要仅按需返回', async () => {
    const inputs: CompactInput[] = [];
    let call = 0;
    const ctx = await setup({ compressor: { compress: async (input) => {
      inputs.push(input);
      call += 1;
      return reply(input, '杭州出行', call === 1 ? { media: [{ type: 'photo', id: 'ph_forged' }] } : {});
    } } });
    utterance(ctx, 'utt_1', '这是我的车票', 100);
    asr(ctx, '这是我的车票');
    ctx.sessionTranscript.flush('s1');
    ctx.sessionTranscript.appendVision('s1', { ts: 200, text: '【照片】G7512 次火车票，杭州东', meta: { photoId: 'ph_ticket' } });
    await ctx.foregroundMemory.flushForHandoff('s1', 'default');
    expect(inputs[0]?.records.map((record) => record.source)).toEqual(['asr', 'vision']);

    const first = ctx.foregroundMemory.get('s1', 'default')!.events[0]!;
    expect(first.media).toEqual([{ type: 'utterance', id: 'utt_1' }, { type: 'photo', id: 'ph_ticket' }]);
    expect(ctx.foregroundMemory.get('s1', 'default')!.text).toContain('关联素材：录音 utt_1、照片 ph_ticket');

    // 第二批只有键入文字：更新同一事件，旧素材引用保留
    ctx.sessionTranscript.observe('s1', { type: 'transcript.delta', role: 'user', source: 'typed', text: '改签到后天' });
    ctx.sessionTranscript.flush('s1');
    await ctx.foregroundMemory.flushForHandoff('s1', 'default');
    const events = ctx.foregroundMemory.get('s1', 'default')!.events;
    expect(events).toHaveLength(1);
    expect(events[0]!.media).toEqual(first.media);

    const plain = await ctx.foregroundMemory.retrieve('杭州出行', 'default');
    expect(plain.events[0]).toMatchObject({ title: '杭州出行', media: first.media });
    expect(plain.events[0]).not.toHaveProperty('summary');
    const detailed = await ctx.foregroundMemory.retrieve('杭州出行', 'default', undefined, { withSummary: true });
    expect(detailed.events[0]).toMatchObject({ kind: 'episode', summary: '杭州出行摘要' });
  });

  it('没有多模态来源的事件不写 media 字段（旧事件 JSON 形状不变）', async () => {
    const ctx = await setup({ compressor: { compress: async (input) => reply(input, '纯文字') } });
    ctx.sessionTranscript.observe('s1', { type: 'transcript.delta', role: 'user', source: 'typed', text: '只是打字' });
    ctx.sessionTranscript.flush('s1');
    await ctx.foregroundMemory.flushForHandoff('s1', 'default');
    const json = ctx.sqlite.db.prepare("SELECT event_json FROM memory_events WHERE session_id = 's1'").pluck().get() as string;
    expect(JSON.parse(json)).not.toHaveProperty('media');
    expect((await ctx.foregroundMemory.retrieve('纯文字', 'default')).events[0]?.media).toEqual([]);
  });
});

describe('看图描述（任务模型）', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const settings = (model: string) => () => ({ endpoint: 'https://llm.test/v1', apiKey: 'k', model, maxOutputTokens: 512 });

  it('OpenAI-compatible：image_url data URL + 文本指令，取 choices[0] 文本', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: '<think>x</think> 一张车票 ' } }] })));
    const text = await new HttpPhotoDescriber(settings('qwen-vl'), fetchImpl as unknown as typeof fetch).describe(jpeg, new AbortController().signal);
    expect(text).toBe('一张车票');
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://llm.test/v1/chat/completions');
    const body = JSON.parse(String(init.body));
    expect(body.messages[1].content[0]).toEqual({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${jpeg.toString('base64')}` } });
    expect(body.messages[0].role).toBe('system');
  });

  it('Anthropic：base64 image 块，走 /v1/messages', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ content: [{ type: 'text', text: '一张车票' }] })));
    await new HttpPhotoDescriber(settings('claude-sonnet'), fetchImpl as unknown as typeof fetch).describe(jpeg, new AbortController().signal);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://llm.test/v1/messages');
    const body = JSON.parse(String(init.body));
    expect(body.messages[0].content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } });
    expect(body.system).toContain('看图记录员');
  });

  it('超大图片、HTTP 失败、空回复都只回已知错误码；描述按上限截断', async () => {
    const ok = vi.fn(async () => new Response('{}'));
    const big = new HttpPhotoDescriber(settings('m'), ok as unknown as typeof fetch);
    await expect(big.describe(Buffer.alloc(PHOTO_CAPTION_MAX_BYTES + 1), new AbortController().signal)).rejects.toThrow('caption_image_too_large');
    expect(ok).not.toHaveBeenCalled();
    const http = new HttpPhotoDescriber(settings('m'), (async () => new Response('secret body', { status: 400 })) as typeof fetch);
    await expect(http.describe(jpeg, new AbortController().signal)).rejects.toThrow('caption_http_400');
    await expect(big.describe(jpeg, new AbortController().signal)).rejects.toThrow('caption_empty_response');
    expect(clampCaption('字'.repeat(PHOTO_CAPTION_MAX_CHARS + 10))).toHaveLength(PHOTO_CAPTION_MAX_CHARS + 1);
  });

  it('ForegroundMemoryCenter.describePhoto：开关关闭不请求；失败折叠为错误码，不抛错', async () => {
    const describe = vi.fn(async () => { throw new Error('upstream said: secret'); });
    const ctx = await setup({ describer: { describe } });
    expect(await ctx.foregroundMemory.describePhoto(jpeg)).toEqual({ error: 'caption_failed' });
    ctx.configCenter.set('foreground-memory', 'photoCaptionEnabled', false);
    expect(ctx.foregroundMemory.photoCaptionEnabled).toBe(false);
    expect(await ctx.foregroundMemory.describePhoto(jpeg)).toEqual({ error: 'caption_disabled' });
    expect(describe).toHaveBeenCalledTimes(1);
  });
});

describe('后台 search_memory 检索对话事件', () => {
  it('未限定 kind 时附带记忆事件（对话事件带摘要 + 照片 / 录音引用 + 会话时刻）；限定 kind 只查 L2', async () => {
    const ctx = await setup({ brain: true, compressor: { compress: async (input) => reply(input, '火车票照片') } });
    utterance(ctx, 'utt_1', '帮我记一下这张票', 100);
    asr(ctx, '帮我记一下这张票');
    ctx.sessionTranscript.flush('s1');
    ctx.sessionTranscript.appendVision('s1', { ts: 200, text: '【照片】G7512 次', meta: { photoId: 'ph_ticket' } });
    await ctx.foregroundMemory.flushForHandoff('s1', 'default');

    const result = await ctx.brain.toolExecutor.execute('search_memory', JSON.stringify({ query: '火车票照片' }), { taskId: 't1' });
    expect(result.spoken).toContain('记忆事件 1 条');
    expect(result.spoken).toContain('火车票照片：火车票照片摘要（未完成）');
    expect(result.spoken).toContain('照片 ph_ticket');
    expect(result.spoken).toMatch(/录音 utt_\w+/); // 列出录音段 id，可交给 view_memory_media
    expect(result.spoken).toMatch(/会话 s1 .*（at=\d+）/); // 会话与时刻，可取 L0 画面帧
    expect(result.spoken).toContain('view_memory_media');

    const scoped = await ctx.brain.toolExecutor.execute('search_memory', JSON.stringify({ query: '火车票照片', kind: 'note' }), { taskId: 't1' });
    expect(scoped.spoken).not.toContain('记忆事件');
  });
});
