/**
 * 会话导出组装单测（services/session-export.ts）：
 * - manifest 形状对齐 AgentBundle（topic/sessions/messages/
 *   voice_utterances/tool_call_logs/session_events/units/o5_snapshots/
 *   model_protocol_history + _compat 差异清单）；
 * - messages 由 utterances 文字面生成（transcript），voice_utterances.message_id=seq；
 * - 音频清单走 RecordingCenter.audioFilePath（防穿越 + 存在性）；纯文字段无音频条目；
 * - model_protocol_history 为 wire 全量（含 sp_tokens 行）；
 * - 会话不存在返回 undefined；无 audioFilePath 时 manifest 完整、音频清单为空。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { contentLabellingEnabled } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { buildSessionExport, createSessionExportGateway } from '../src/services/session-export';
import { writePcm16Wav } from '../src/plugins/recording';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as recordingPlugin from '../src/plugins/recording';
import * as wireLedgerPlugin from '../src/plugins/wire-ledger';

const contexts: Context[] = [];
const tmpRoots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of tmpRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const SESSION_ID = 'sess-export-1';
const UTT_AUDIO_ID = 'utt-audio-1';
const UTT_TEXT_ID = 'utt-text-2';
const T0 = 1_700_000_000_000;

async function createExportHarness(): Promise<{ ctx: Context; root: string }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-export-'));
  tmpRoots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(wireLedgerPlugin);
  ctx.plugin(recordingPlugin, { recordingsRoot: root });
  await ctx.start();
  contexts.push(ctx);
  const db = ctx.sqlite.db;

  // 会话（已结束 + 已保留）
  db.prepare(
    'INSERT INTO sessions (id, copy_id, parent_id, status, created_at, updated_at, pinned) VALUES (?, ?, ?, ?, ?, ?, 1)',
  ).run(SESSION_ID, '0', null, 'closed', T0, T0 + 60_000);
  // units：两拍（listen → speak，第二拍带打断）
  db.prepare(
    `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
     VALUES (?, ?, ?, 'up', ?, ?, ?, ?)`,
  ).run(SESSION_ID, 'input-0', 0, '{"backend":"core"}', 'listen', 0, T0 + 1_000);
  db.prepare(
    `INSERT INTO units (session_id, input_id, unit_index, direction, payload, lane, interrupted, created_at)
     VALUES (?, ?, ?, 'up', ?, ?, ?, ?)`,
  ).run(SESSION_ID, 'input-1', 1, '{"backend":"core"}', 'speak', 1, T0 + 2_000);
  // 工具调用
  db.prepare(
    `INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at)
     VALUES (?, 'tc-1', 'delegate_task', '{"q":"查天气"}', '晴', 'done', 1234, ?)`,
  ).run(SESSION_ID, T0 + 1_500);
  // utterances：一段用户语音（有 WAV）+ 一段助手纯文字
  const audioRel = path.join(SESSION_ID, `${UTT_AUDIO_ID}.wav`);
  writePcm16Wav(path.join(root, audioRel), new Uint8Array(3_200), 16_000);
  db.prepare(
    `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, created_at)
     VALUES (?, ?, 'user', ?, 100, ?, '今天天气怎么样', 'asr', 0, 1, ?)`,
  ).run(UTT_AUDIO_ID, SESSION_ID, T0 + 1_000, audioRel, T0 + 1_200);
  db.prepare(
    `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, created_at)
     VALUES (?, ?, 'assistant', ?, 0, '', '晴，适合出门', 'model', 1, 1, ?)`,
  ).run(UTT_TEXT_ID, SESSION_ID, T0 + 2_000, T0 + 2_100);
  // wire 台账：上行 init + 下行 sp_token（红线 §14.3 只存——导出必须带上）
  ctx.wireLedger.record({ sessionId: SESSION_ID, direction: 'up', payload: { type: 'session.init' }, ts: T0 });
  ctx.wireLedger.record({
    sessionId: SESSION_ID,
    direction: 'down',
    payload: { type: 'response.output.sp_tokens', token: 'no_action' },
    ts: T0 + 500,
  });
  return { ctx, root };
}

describe('session-export / manifest 组装', () => {
  it('AgentBundle 形状齐全：transcript/录音元数据/工具/units/wire 全量 + _compat', async () => {
    const { ctx, root } = await createExportHarness();
    const gateway = createSessionExportGateway(ctx);
    const result = gateway.buildExport(SESSION_ID);
    expect(result).toBeDefined();
    const { manifest, audioFiles } = result!;

    // topic：会话即 topic
    expect(manifest.topic.topic_id).toBe(SESSION_ID);
    expect(manifest.topic.id).toBeNull();
    expect(manifest.topic.last_seq).toBe(2);

    // sessions：结束时间 + _harness（pinned 真值）
    expect(manifest.sessions).toHaveLength(1);
    expect(manifest.sessions[0]?.started_at).toBe(new Date(T0).toISOString());
    expect(manifest.sessions[0]?.ended_at).toBe(new Date(T0 + 60_000).toISOString());
    expect(manifest.sessions[0]?._harness.pinned).toBe(true);
    expect(manifest.sessions[0]?._harness.status).toBe('closed');

    // messages(transcript)：utterances 文字面，时间升序 seq 1..n
    expect(manifest.messages.map((m) => [m.seq, m.role, m.modality, m.content])).toEqual([
      [1, 'user', 'voice', '今天天气怎么样'],
      [2, 'assistant', 'text', '晴，适合出门'],
    ]);

    // voice_utterances：message_id=seq；音频段带 zip 内路径，纯文字段为 null
    expect(manifest.voice_utterances).toHaveLength(2);
    const [voiceA, voiceB] = manifest.voice_utterances;
    expect(voiceA?.voice_id).toBe(UTT_AUDIO_ID);
    expect(voiceA?.message_id).toBe(1);
    expect(voiceA?.transcript).toBe('今天天气怎么样');
    expect(voiceA?._harness.audio_file).toBe(`recordings/${UTT_AUDIO_ID}.wav`);
    expect(voiceA?._harness.text_source).toBe('asr');
    expect(voiceA?._harness.sample_rate).toBe(16_000);
    expect(voiceB?._harness.audio_file).toBeNull();
    expect(voiceB?._harness.sample_rate).toBe(24_000);

    // 音频清单：只有有 WAV 的段；绝对路径真实存在（防穿越在 RecordingCenter 校验）
    expect(audioFiles).toHaveLength(1);
    expect(audioFiles[0]?.zipPath).toBe(`recordings/${UTT_AUDIO_ID}.wav`);
    expect(audioFiles[0]?.absPath.startsWith(root)).toBe(true);
    expect(fs.existsSync(audioFiles[0]?.absPath ?? '')).toBe(true);

    // tool_call_logs：done → success=true；对不上的字段置 null
    expect(manifest.tool_call_logs).toHaveLength(1);
    expect(manifest.tool_call_logs[0]?.tool_name).toBe('delegate_task');
    expect(manifest.tool_call_logs[0]?.success).toBe(true);
    expect(manifest.tool_call_logs[0]?.agent_turn_id).toBeNull();
    expect(manifest.tool_call_logs[0]?.category).toBeNull();

    // units（BundleUnit 形）+ session_events（stage=lane）
    expect(manifest.units.map((u) => [u.unit_index, u.t_start_ms, u.dur_ms, u.tracks_json])).toEqual([
      [0, 1_000, 1_000, null],
      [1, 2_000, 1_000, null],
    ]);
    expect(JSON.parse(manifest.units[1]?.metadata ?? '{}')).toMatchObject({ lane: 'speak', interrupted: true });
    expect(manifest.session_events.map((e) => e.stage)).toEqual(['listen', 'speak']);
    expect(manifest.session_events_truncated).toBe(false);

    // model_protocol_history：wire 全量（含 sp_tokens 行）
    expect(manifest.model_protocol_history.map((h) => [h.ordinal, h.direction, h.event_type])).toEqual([
      [1, 'up', 'session.init'],
      [2, 'down', 'response.output.sp_tokens'],
    ]);
    expect(JSON.parse(manifest.model_protocol_history[1]?.event_json ?? '{}')).toEqual({
      type: 'response.output.sp_tokens',
      token: 'no_action',
    });
    expect(manifest.model_protocol_history[0]?.adapter_profile).toBeNull();

    // o5_snapshots 恒空 + _compat 差异清单
    expect(manifest.o5_snapshots).toEqual([]);
    expect(manifest._compat.bundle_ref).toContain('bundle.go');
    expect(manifest._compat.nulled_fields.units).toContain('tracks_json');
    expect(manifest._compat.notes.join('\n')).toContain('sp_tokens');
  });

  it('写标识的发行版：旧版 AI 音频从 ZIP 单独取出仍有来源标识，原始用户文件保持不变', async () => {
    const { ctx, root } = await createExportHarness();
    const originalFile = path.join(root, SESSION_ID, `${UTT_AUDIO_ID}.wav`);
    const original = fs.readFileSync(originalFile);
    ctx.sqlite.db.prepare('UPDATE utterances SET role = ? WHERE id = ?').run('assistant', UTT_AUDIO_ID);
    const result = buildSessionExport(ctx.sqlite.db, SESSION_ID, { audioFilePath: () => originalFile, contentLabelling: true })!;
    expect(result.manifest.content_provenance).toMatchObject({ source: 'mixed', sessionId: SESSION_ID });
    expect(JSON.parse(result.manifest.messages[0]!.metadata!)).toMatchObject({ content_provenance: { source: 'ai_generated', contentId: UTT_AUDIO_ID } });
    const audio = Buffer.from(result.audioFiles[0]!.data!);
    expect(audio.readUInt32LE(4)).toBe(audio.length - 8);
    expect(audio.subarray(44, 44 + 3200)).toEqual(original.subarray(44));
    const metadataOffset = 44 + 3200;
    expect(audio.toString('ascii', metadataOffset, metadataOffset + 4)).toBe('aigl');
    const size = audio.readUInt32LE(metadataOffset + 4);
    expect(JSON.parse(audio.toString('utf8', metadataOffset + 8, metadataOffset + 8 + size))).toMatchObject({ contentId: UTT_AUDIO_ID, sessionId: SESSION_ID, label: 'AI 生成' });
    expect(fs.readFileSync(originalFile)).toEqual(original);
  });

  it('不写标识的发行版：manifest 不带 content_provenance、AI 消息 metadata 回 null、ZIP 里的音频不补标识', async () => {
    const { ctx, root } = await createExportHarness();
    const originalFile = path.join(root, SESSION_ID, `${UTT_AUDIO_ID}.wav`);
    const original = fs.readFileSync(originalFile);
    ctx.sqlite.db.prepare('UPDATE utterances SET role = ? WHERE id = ?').run('assistant', UTT_AUDIO_ID);
    const result = buildSessionExport(ctx.sqlite.db, SESSION_ID, { audioFilePath: () => originalFile, contentLabelling: false })!;
    expect('content_provenance' in result.manifest).toBe(false);
    expect(result.manifest.messages[0]?.role).toBe('assistant');
    expect(result.manifest.messages[0]?.metadata).toBeNull();
    // 关的是标识不是字节通路：音频清单照常，字节与原文件逐字节相同且不含 aigl
    expect(result.audioFiles).toHaveLength(1);
    expect(Buffer.from(result.audioFiles[0]!.data!)).toEqual(original);
    expect(original.toString('ascii')).not.toContain('aigl');
  });

  it('会话不存在返回 undefined；无 audioFilePath 解析器时 manifest 完整、音频清单为空', async () => {
    const { ctx } = await createExportHarness();
    expect(createSessionExportGateway(ctx).buildExport('sess-nope')).toBeUndefined();
    const bare = buildSessionExport(ctx.sqlite.db, SESSION_ID);
    expect(bare?.audioFiles).toEqual([]);
    expect(bare?.manifest.voice_utterances[0]?._harness.audio_file).toBeNull();
    expect(bare?.manifest.messages).toHaveLength(2);
    // 不传 contentLabelling 时跟随本棵树的发行口径（不是用户开关，也没有硬编码的缺省）
    expect(bare?.manifest.content_provenance !== undefined).toBe(contentLabellingEnabled());
  });
});
