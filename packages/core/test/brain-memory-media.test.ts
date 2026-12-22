/**
 * 任务模型看多模态记忆：
 * - 消息转换：OpenAI 兼容把 tool 结果的素材放进紧随这串 tool 消息的 user 消息（image_url / input_audio），没有素材时请求体不变；
 *   Anthropic 把图片放进 tool_result 内容块，音频换成文字说明；对话历史只保留最近几份素材；
 * - view_memory_media：照片（照片库）、录音段（转写 + 可选音频）、画面帧（L0 原始存档按时间窗）；
 * - 端到端：任务里调用 view_memory_media 后，下一轮发给模型的消息带着图片。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as photoAlbumPlugin from '../src/plugins/photo-album';
import * as archivePlugin from '../src/plugins/foreground-archive';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';
import { buildPayload } from '../src/plugins/brain/anthropic-client';
import { MAX_RETAINED_IMAGES, retainRecentMedia, toOpenAiMessages } from '../src/plugins/brain/llm-media';
import { waitFor } from './prompt-locale-harness';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
const contexts: Context[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function buildCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(photoAlbumPlugin, { root: tmp('photos-') });
  ctx.plugin(archivePlugin, { root: tmp('l0-') });
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  ctx.configCenter.set('memory', 'distillEnabled', false);
  return ctx;
}

const silent: LlmClient = { chat: async () => ({ content: '好', toolCalls: [] }) };
const image = { mime: 'image/jpeg' as const, base64: JPEG.toString('base64') };

describe('消息转换', () => {
  it('OpenAI：没有素材时逐项不变；tool 素材放进这串 tool 消息之后的 user 消息', () => {
    const plain: LlmMessage[] = [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }];
    expect(toOpenAiMessages(plain)).toEqual(plain);
    const messages: LlmMessage[] = [
      { role: 'user', content: '看看照片' },
      { role: 'assistant', content: '', tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'view_memory_media', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'search_memory', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: '照片已附上', images: [image] },
      { role: 'tool', tool_call_id: 'c2', content: '无' },
      { role: 'assistant', content: '看到了' },
    ];
    const out = toOpenAiMessages(messages);
    expect(out.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user', 'assistant']);
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '照片已附上' });
    const parts = out[4]!.content as Array<Record<string, unknown>>;
    expect(parts.map((part) => part.type)).toEqual(['text', 'text', 'image_url']);
    expect(parts[1]).toEqual({ type: 'text', text: '[c1]' });
    expect((parts[2]!.image_url as { url: string }).url).toBe(`data:image/jpeg;base64,${image.base64}`);
    const audio = toOpenAiMessages([{ role: 'tool', tool_call_id: 'c3', content: '录音', audio: [{ format: 'wav', base64: 'UklGRg==' }] }]);
    expect((audio[1]!.content as Array<Record<string, unknown>>)[2]).toEqual({ type: 'input_audio', input_audio: { data: 'UklGRg==', format: 'wav' } });
  });

  it('Anthropic：tool_result 内容带 image 块；音频换成文字说明', () => {
    const payload = buildPayload('claude-x', [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'view_memory_media', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '照片已附上', images: [image], audio: [{ format: 'wav', base64: 'x' }] },
    ], undefined, false, false);
    const turns = payload.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const result = turns[2]!.content[0]!;
    expect(result.type).toBe('tool_result');
    const blocks = result.content as Array<Record<string, unknown>>;
    expect(blocks.map((block) => block.type)).toEqual(['text', 'image', 'text']);
    expect(blocks[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.base64 } });
    expect(String(blocks[2]!.text)).toContain('不支持音频');
  });

  it('只保留最近几份素材，更早的去掉并注明', () => {
    const messages: LlmMessage[] = Array.from({ length: MAX_RETAINED_IMAGES + 2 }, (_, i) => ({ role: 'tool', tool_call_id: `c${i}`, content: `r${i}`, images: [image] }));
    const kept = retainRecentMedia(messages);
    expect(kept.filter((m) => m.images !== undefined)).toHaveLength(MAX_RETAINED_IMAGES);
    expect(kept[0]!.images).toBeUndefined();
    expect(kept[0]!.content).toContain('已从上下文省略');
    expect(kept.at(-1)!.images).toHaveLength(1);
    const few = messages.slice(0, 2);
    expect(retainRecentMedia(few)).toBe(few);
  });
});

describe('view_memory_media', () => {
  it('照片：附上图片；不存在的 id 如实说明', async () => {
    const ctx = await buildCtx(silent);
    const photo = ctx.photoAlbum.save({ jpeg: JPEG, width: 640, height: 480, sessionId: 'sess_a' });
    const ok = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'photo', id: photo.id }), { taskId: 't' });
    expect(ok.spoken).toContain(`照片 ${photo.id}`);
    expect(ok.spoken).toContain('640×480');
    expect(ok.images).toEqual([{ mime: 'image/jpeg', base64: JPEG.toString('base64') }]);
    const missing = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'photo', id: 'ph_none' }), { taskId: 't' });
    expect(missing.spoken).toContain('不存在');
    expect(missing.images).toBeUndefined();
  });

  it('录音段：给转写与时间；音频输入默认关，不附音频', async () => {
    const ctx = await buildCtx(silent);
    ctx.sqlite.db.prepare(`INSERT INTO utterances (id, session_id, role, started_at, duration_ms, text, text_source, created_at)
      VALUES ('utt_1', 'sess_a', 'user', 1000, 2500, '明天去杭州', 'asr', 0)`).run();
    const result = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'utterance', id: 'utt_1' }), { taskId: 't' });
    expect(result.spoken).toContain('「明天去杭州」');
    expect(result.spoken).toContain('2.5 秒');
    expect(result.spoken).toContain('audioInputEnabled');
    expect(result.audio).toBeUndefined();
  });

  it('画面帧：按会话与时刻从原始存档取图；缺参数或没有画面时如实说明', async () => {
    const ctx = await buildCtx(silent);
    const at = Date.now();
    ctx.foregroundArchive.record('sess_v', 'model', 'in', { type: 'input.append', input: { video_frames: [JPEG.toString('base64')] } });
    ctx.foregroundArchive.record('sess_v', 'model', 'in', { type: 'input.append', input: { video_frames: [JPEG.toString('base64')] } });
    await ctx.foregroundArchive.flush();
    const result = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'frames', session_id: 'sess_v', at, count: 1 }), { taskId: 't' });
    expect(result.spoken).toContain('1 帧已附上');
    expect(result.images).toHaveLength(1);
    const iso = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'frames', session_id: 'sess_v', at: new Date(at).toISOString() }), { taskId: 't' });
    expect(iso.images).toHaveLength(2);
    const none = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'frames', session_id: 'sess_v', at: at - 3_600_000 }), { taskId: 't' });
    expect(none.spoken).toContain('没有存下画面');
    const bad = await ctx.brain.toolExecutor.execute('view_memory_media', JSON.stringify({ type: 'frames', session_id: 'sess_v' }), { taskId: 't' });
    expect(bad.spoken).toContain('[参数错误]');
  });

  it('端到端：任务里调用后，下一轮发给模型的 tool 消息带着图片', async () => {
    const seen: LlmMessage[][] = [];
    let photoId = '';
    const llm: LlmClient = {
      async chat(messages: LlmMessage[]): Promise<LlmChatResponse> {
        seen.push(messages.map((message) => ({ ...message })));
        if (seen.length === 1) {
          return { content: '', toolCalls: [{ id: 'call_1', name: 'view_memory_media', arguments: JSON.stringify({ type: 'photo', id: photoId }) }] };
        }
        return { content: '照片里是一张火车票。', toolCalls: [] };
      },
    };
    const ctx = await buildCtx(llm);
    photoId = ctx.photoAlbum.save({ jpeg: JPEG, width: 10, height: 10 }).id;
    const task = ctx.brain.delegate('看看我之前拍的那张照片是什么');
    await waitFor(() => ctx.brain.observe(task.id)?.status === 'done', 5_000);
    const toolMessage = seen[1]!.find((message) => message.role === 'tool' && message.tool_call_id === 'call_1')!;
    expect(toolMessage.images).toEqual([{ mime: 'image/jpeg', base64: JPEG.toString('base64') }]);
  });
});
