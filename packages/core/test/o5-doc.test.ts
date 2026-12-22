/**
 * AgentBundle→O5 doc 转换单测（services/o5-doc.ts）：
 * - 五轨映射：user_audio←用户 utterance（音频引用+transcript）、ai_spoken←助手
 *   utterance（text）、ai_non_spoken←tool_call+think 连续段、input_event←终态回填、
 *   user_video←wire 视频佐证（media.summary 桶 + 携帧 input.append，桶合并）；
 * - 时间轴：start_trigger 用 type=global 绝对秒（相对会话最早记录时刻）；
 * - system 面来自 wire session.init（仅 text 段 + tools 原样）；
 * - 空轨处理：无数据的轨 segments=[]（五 key 恒在——ParseDoc 只要求 tracks 对象在）；
 * - 边界：无终态工具行不落回填段（告警）；音频文件缺失段仍带真实时长（告警）；
 *   会话不存在返回 undefined；
 * - STORE zip 写入/解包往返（core 侧独立实现，与 admin-server zip.ts 同源）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { contentLabellingEnabled } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { buildO5Doc, buildStoredZip, readStoredZipEntries } from '../src/services/o5-doc';
import { pcm16WavBytes } from '../src/plugins/recording/wav';

const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const SESSION_ID = 'sess-o5doc-1';
const T0 = 1_700_000_000_000;

/** 内存库 + 一个会话骨架（各测试按需补数据）。 */
async function createDb(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  ctx.sqlite.db
    .prepare('INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .run(SESSION_ID, '0', null, 'closed', T0, T0 + 60_000);
  return ctx;
}

function insertUtterance(
  ctx: Context,
  id: string,
  role: string,
  startedAt: number,
  durationMs: number,
  audioPath: string,
  text: string,
): void {
  ctx.sqlite.db
    .prepare(
      `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'asr', 0, 0, ?)`,
    )
    .run(id, SESSION_ID, role, startedAt, durationMs, audioPath, text, startedAt + durationMs);
}

function insertUnit(ctx: Context, unitIndex: number, lane: string, createdAt: number): void {
  ctx.sqlite.db
    .prepare(
      `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
       VALUES (?, ?, ?, 'up', '{}', ?, 0, ?)`,
    )
    .run(SESSION_ID, `input-${unitIndex}`, unitIndex, lane, createdAt);
}

function insertWire(ctx: Context, ordinal: number, eventType: string, payload: unknown, createdAt: number): void {
  ctx.sqlite.db
    .prepare(
      `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, unit_index, committed, size_bytes, created_at)
       VALUES (?, 1, ?, 'up', ?, ?, NULL, NULL, 0, ?)`,
    )
    .run(SESSION_ID, ordinal, eventType, JSON.stringify(payload), createdAt);
}

describe('o5-doc / 五轨映射', () => {
  it('utterances→user_audio/ai_spoken、tool_call_log→tool_call+tool_response、global 触发器绝对秒', async () => {
    const ctx = await createDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-o5doc-'));
    tmpRoots.push(root);
    const wavAbs = path.join(root, 'utt-u1.wav');
    fs.writeFileSync(wavAbs, Buffer.from('RIFFfake'));
    insertUtterance(ctx, 'utt-u1', 'user', T0 + 2_000, 1_500, 'x/utt-u1.wav', '今天天气怎么样');
    insertUtterance(ctx, 'utt-a1', 'assistant', T0 + 5_000, 2_000, '', '晴，适合出门');
    ctx.sqlite.db
      .prepare(
        `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at)
         VALUES (?, 'tc-1', 'delegate_task', '{"q":"查天气"}', '晴 25 度', 'done', 1000, ?)`,
      )
      .run(SESSION_ID, T0 + 3_000);

    const built = buildO5Doc(ctx.sqlite.db, SESSION_ID, {
      audioFilePath: (uttId) => (uttId === 'utt-u1' ? wavAbs : undefined),
    });
    expect(built).toBeDefined();
    const { doc, fileName, mediaFiles, warnings } = built!;

    expect(fileName).toBe(`${SESSION_ID}.o5.json`);
    expect(doc.data_id).toBe(`duplex:cpm-harness-${SESSION_ID}`);
    // 五轨 key 恒在
    expect(Object.keys(doc.tracks).sort()).toEqual(['ai_non_spoken', 'ai_spoken', 'input_event', 'user_audio', 'user_video']);

    // user_audio：音频引用 media/<uttId>.wav + transcript + 绝对秒（t0=session.created_at 最早）
    expect(doc.tracks.user_audio.segments).toHaveLength(1);
    const userSeg = doc.tracks.user_audio.segments[0]!;
    expect(userSeg.transcript).toBe('今天天气怎么样');
    expect(userSeg.audio).toMatchObject({
      __class__: 'O5LazyAudio',
      duration_sec: 1.5,
      shape: [24_000],
      file_path: 'media/utt-u1.wav',
    });
    expect(userSeg.start_trigger).toEqual({ refs: [{ type: 'global', offset_sec: 2 }], mode: 'immediate' });
    expect(mediaFiles).toMatchObject([{ zipPath: 'media/utt-u1.wav', absPath: wavAbs }]);
    expect(Buffer.from(mediaFiles[0]!.data!)).toEqual(fs.readFileSync(wavAbs));

    // ai_spoken：助手段 text；无音频文件但时长真实 → 仍带 DocMedia + 告警
    expect(doc.tracks.ai_spoken.segments).toHaveLength(1);
    const spokenSeg = doc.tracks.ai_spoken.segments[0]!;
    expect(spokenSeg.text).toBe('晴，适合出门');
    expect(spokenSeg.audio?.duration_sec).toBe(2);
    expect(spokenSeg.start_trigger?.refs[0]?.offset_sec).toBe(5);
    expect(warnings.some((w) => w.includes('utt-a1'))).toBe(true);

    // ai_non_spoken：tool_call（created_at=开始）；input_event：回填落点 = +duration_ms
    expect(doc.tracks.ai_non_spoken.segments).toHaveLength(1);
    expect(doc.tracks.ai_non_spoken.segments[0]).toEqual({
      start_trigger: { refs: [{ type: 'global', offset_sec: 3 }], mode: 'immediate' },
      content: { kind: 'tool_call', tool_call_id: 'tc-1', name: 'delegate_task', arguments: { q: '查天气' } },
      abort_trigger: null,
    });
    expect(doc.tracks.input_event.segments).toHaveLength(1);
    expect(doc.tracks.input_event.segments[0]).toEqual({
      start_trigger: { refs: [{ type: 'global', offset_sec: 4 }], mode: 'immediate' },
      event: { kind: 'tool_response', tool_call_id: 'tc-1', contents: [{ kind: 'text', text: '晴 25 度' }] },
    });

    // metadata 证据链：real_time = 会话最早记录时刻 RFC3339
    expect(doc.metadata['real_time']).toEqual({ enabled: true, start: new Date(T0).toISOString() });
  });

  it('think 连续段→ai_non_spoken（text 空）；speak 段无对应 utterance 只告警不造假', async () => {
    const ctx = await createDb();
    // think 三拍连续（1s 节拍）→ 一段；隔 5s 再一拍 → 第二段
    insertUnit(ctx, 0, 'think', T0 + 1_000);
    insertUnit(ctx, 1, 'think', T0 + 2_000);
    insertUnit(ctx, 2, 'think', T0 + 3_000);
    insertUnit(ctx, 3, 'think', T0 + 8_000);
    // speak 两拍但无 assistant utterance → 告警
    insertUnit(ctx, 4, 'speak', T0 + 10_000);
    insertUnit(ctx, 5, 'speak', T0 + 11_000);

    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    const thinkSegs = doc.tracks.ai_non_spoken.segments.filter((s) => s.content.kind === 'think');
    expect(thinkSegs).toHaveLength(2);
    expect(thinkSegs[0]?.start_trigger?.refs[0]?.offset_sec).toBe(1);
    expect(thinkSegs[1]?.start_trigger?.refs[0]?.offset_sec).toBe(8);
    expect(thinkSegs[0]?.content).toEqual({ kind: 'think', text: '' });
    expect(doc.tracks.ai_spoken.segments).toHaveLength(0);
    expect(warnings.some((w) => w.includes('speak 连续段'))).toBe(true);
  });

  it('user_video：media.summary 视频桶 + 携帧 input.append 合并为捕获区间；无帧则轨空', async () => {
    const ctx = await createDb();
    // 两个相邻视频秒桶（间隔 1s ≤ 2s 合并）+ 远处一条携帧 input.append（独立成段）
    insertWire(ctx, 1, 'media.summary', { __mediaSummary: true, source: 'video.frame', count: 5, firstTs: T0 + 1_000, lastTs: T0 + 1_900 }, T0 + 1_900);
    insertWire(ctx, 2, 'media.summary', { __mediaSummary: true, source: 'video.frame', count: 4, firstTs: T0 + 2_900, lastTs: T0 + 3_800 }, T0 + 3_800);
    // 音频桶不算视频佐证
    insertWire(ctx, 3, 'media.summary', { __mediaSummary: true, source: 'audio.chunk', count: 9, firstTs: T0 + 1_000, lastTs: T0 + 1_900 }, T0 + 1_900);
    insertWire(ctx, 4, 'input.append', { type: 'input.append', input: { video_frames: [{ __media: true }] } }, T0 + 20_000);

    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    expect(doc.tracks.user_video.segments).toHaveLength(2);
    const [spanA, spanB] = doc.tracks.user_video.segments;
    expect(spanA?.video).toMatchObject({ __class__: 'O5LazyVideo', duration_sec: 2.8 });
    expect(spanA?.start_trigger?.refs[0]?.offset_sec).toBe(1);
    expect(spanB?.video?.duration_sec).toBe(1); // 单点佐证按秒桶粒度至少 1s
    expect(spanB?.start_trigger?.refs[0]?.offset_sec).toBe(20);
    expect(warnings.some((w) => w.includes('user_video'))).toBe(true);

    // 无帧 → 轨空（另起纯净会话验证）
    const ctx2 = await createDb();
    expect(buildO5Doc(ctx2.sqlite.db, SESSION_ID)!.doc.tracks.user_video.segments).toEqual([]);
  });

  it('system 面来自 session.init（仅 text 段，非 text 段计数告警；tools 原样）', async () => {
    const ctx = await createDb();
    insertWire(
      ctx,
      1,
      'session.init',
      {
        type: 'session.init',
        system: {
          segments: [
            { kind: 'text', text: '你是语音助手\n' },
            { kind: 'audio', audio: { source: 'path', file_path: '/ref.wav' } },
            { kind: 'text', text: '任务：闲聊' },
          ],
          tools: [{ type: 'function', function: { name: 'delegate_task' } }],
        },
      },
      T0,
    );
    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    expect(doc.system.segments).toEqual([
      { kind: 'text', text: '你是语音助手\n' },
      { kind: 'text', text: '任务：闲聊' },
    ]);
    expect(doc.system.tools).toEqual([{ type: 'function', function: { name: 'delegate_task' } }]);
    expect(warnings.some((w) => w.includes('非 text 段'))).toBe(true);
    expect(doc.unit_policy).toEqual({
      unit_sec: 1,
      non_spoken_budgets_while_listening: [],
      non_spoken_budgets_while_speaking: [],
      spoken_prelook_sec: 0.3,
    });
  });

  it('边界：无终态工具行不落回填段（告警）；会话不存在返回 undefined', async () => {
    const ctx = await createDb();
    ctx.sqlite.db
      .prepare(
        `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, status, created_at)
         VALUES (?, 'tc-run', 'delegate_task', 'not-json', 'running', ?)`,
      )
      .run(SESSION_ID, T0 + 1_000);
    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    // tool_call 在（args 非 JSON 保底 _raw），回填段不落
    expect(doc.tracks.ai_non_spoken.segments).toHaveLength(1);
    expect(doc.tracks.ai_non_spoken.segments[0]?.content).toMatchObject({ kind: 'tool_call', arguments: { _raw: 'not-json' } });
    expect(doc.tracks.input_event.segments).toEqual([]);
    expect(warnings.some((w) => w.includes('tc-run'))).toBe(true);

    expect(buildO5Doc(ctx.sqlite.db, 'sess-nope')).toBeUndefined();
  });

  it('模型放弃的调用：abort_trigger=放弃时刻、不落回填段也不告警；解析失败的调用不造段', async () => {
    const ctx = await createDb();
    const insert = ctx.sqlite.db.prepare(
      `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run(SESSION_ID, 'tc-aborted', 'delegate_task', '{"message":"查天气"}', '模型放弃（aborted）', 'aborted', 2_500, T0 + 1_000);
    insert.run(SESSION_ID, 'tc-invalid', '', '', 'incomplete_bpe_at_stream_end', 'invalid', 0, T0 + 2_000);
    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    expect(doc.tracks.ai_non_spoken.segments).toHaveLength(1);
    const segment = doc.tracks.ai_non_spoken.segments[0]!;
    expect(segment.content).toMatchObject({ kind: 'tool_call', tool_call_id: 'tc-aborted', name: 'delegate_task' });
    expect(segment.abort_trigger).toEqual({ refs: [{ type: 'global', offset_sec: 3.5 }], mode: 'immediate' });
    expect(doc.tracks.input_event.segments).toEqual([]);
    expect(warnings.some((w) => w.includes('tc-aborted'))).toBe(false);
  });

  it('来源标识按发行口径：写标识的发行版 metadata 带 content_provenance、助手媒体补 aigl；不写的两样都没有（媒体照样打包）', async () => {
    const ctx = await createDb();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-o5doc-label-'));
    tmpRoots.push(root);
    const wavAbs = path.join(root, 'utt-a1.wav');
    const original = pcm16WavBytes(new Uint8Array(480), 24_000);
    fs.writeFileSync(wavAbs, original);
    insertUtterance(ctx, 'utt-a1', 'assistant', T0 + 1_000, 10, 'x/utt-a1.wav', '晴，适合出门');
    const audioFilePath = (uttId: string): string | undefined => (uttId === 'utt-a1' ? wavAbs : undefined);

    const on = buildO5Doc(ctx.sqlite.db, SESSION_ID, { audioFilePath, contentLabelling: true })!;
    expect(on.doc.metadata.content_provenance).toMatchObject({ source: 'mixed', sessionId: SESSION_ID });
    expect(Buffer.from(on.mediaFiles[0]!.data!).toString('ascii')).toContain('aigl');

    const off = buildO5Doc(ctx.sqlite.db, SESSION_ID, { audioFilePath, contentLabelling: false })!;
    expect('content_provenance' in off.doc.metadata).toBe(false);
    // 关的是标识不是字节通路：媒体清单与字节照旧
    expect(off.mediaFiles).toMatchObject([{ zipPath: 'media/utt-a1.wav', absPath: wavAbs }]);
    expect(Buffer.from(off.mediaFiles[0]!.data!)).toEqual(original);
    expect(fs.readFileSync(wavAbs)).toEqual(original);

    // 不传时跟随本棵树的发行口径（没有硬编码缺省，也不是用户开关）
    const bare = buildO5Doc(ctx.sqlite.db, SESSION_ID, { audioFilePath })!;
    expect('content_provenance' in bare.doc.metadata).toBe(contentLabellingEnabled());
  });
});

describe('o5-doc / STORE zip', () => {
  it('tool_response 只给真送达 MiniCPM-o 5.5 的回填：按管道台账闭合方式判断，不看状态', async () => {
    const ctx = await createDb();
    const insert = ctx.sqlite.db.prepare(
      `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at, close_kind)
       VALUES (?, ?, 'delegate_task', '{}', ?, ?, 1000, ?, ?)`,
    );
    // 送达：结论 / 【忽略】/ 取消告知（会话中途被停下，状态 cancelled 也算送达）
    insert.run(SESSION_ID, 'tc-result', '晴 25 度', 'done', T0 + 1_000, 'result');
    insert.run(SESSION_ID, 'tc-ignore', '【忽略】', 'done', T0 + 2_000, 'ignore');
    insert.run(SESSION_ID, 'tc-stop', '后台任务已取消。', 'cancelled', T0 + 3_000, 'cancel_notice');
    // 没送达：会话结束收口 / 会话关闭后才补记的结论（状态 done、结论齐全也不算）/ 语音模型连接不在
    insert.run(SESSION_ID, 'tc-end', '会话结束，任务已停止', 'cancelled', T0 + 4_000, 'session_gone');
    insert.run(SESSION_ID, 'tc-late', '会话结束后才做完的结论', 'done', T0 + 5_000, 'session_gone');
    insert.run(SESSION_ID, 'tc-offline', '晴', 'done', T0 + 6_000, 'undelivered');
    // 后台任务自己的工具调用：不是 O5 发起的，不进 O5 轨
    insert.run(SESSION_ID, 'call_bg', '[web_search] 3 条', 'done', T0 + 7_000, 'background');
    // 老库行（无送达记录）：沿用旧口径（有结论即算）
    insert.run(SESSION_ID, 'tc-legacy', '老结论', 'done', T0 + 8_000, null);

    const { doc, warnings } = buildO5Doc(ctx.sqlite.db, SESSION_ID)!;
    const calls = doc.tracks.ai_non_spoken.segments.map((segment) => (segment.content as { tool_call_id?: string }).tool_call_id);
    expect(calls).toEqual(['tc-result', 'tc-ignore', 'tc-stop', 'tc-end', 'tc-late', 'tc-offline', 'tc-legacy']);
    // 没送达的调用照实保留调用本身（不是模型放弃：abort_trigger 仍为 null），只是不落回填段
    expect(doc.tracks.ai_non_spoken.segments.every((segment) => segment.abort_trigger === null)).toBe(true);
    const responses = doc.tracks.input_event.segments.map((segment) => segment.event.tool_call_id);
    expect(responses).toEqual(['tc-result', 'tc-ignore', 'tc-stop', 'tc-legacy']);
    expect(doc.tracks.input_event.segments[2]!.event.contents).toEqual([{ kind: 'text', text: '后台任务已取消。' }]);
    for (const id of ['tc-end', 'tc-late', 'tc-offline']) expect(warnings.some((w) => w.includes(id) && w.includes('没有送达 MiniCPM-o 5.5'))).toBe(true);
    expect(warnings.some((w) => w.includes('call_bg'))).toBe(false);
  });

  it('写入/解包往返（o5.json + media WAV 字节一致）', () => {
    const entries = [
      { name: 'sess.o5.json', data: Buffer.from(JSON.stringify({ tracks: {} }), 'utf8') },
      { name: 'media/utt-1.wav', data: Buffer.from([0x52, 0x49, 0x46, 0x46, 0, 1, 2, 3]) },
    ];
    const zip = buildStoredZip(entries);
    // PK 魔数（导入侧 isZip 嗅探口径）
    expect(zip.subarray(0, 2).toString('latin1')).toBe('PK');
    const unpacked = readStoredZipEntries(zip);
    expect(unpacked.map((e) => e.name)).toEqual(['sess.o5.json', 'media/utt-1.wav']);
    expect(unpacked[0]!.data.equals(entries[0]!.data)).toBe(true);
    expect(unpacked[1]!.data.equals(entries[1]!.data)).toBe(true);
  });
});
