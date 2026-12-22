import * as archivePlugin from '../src/plugins/foreground-archive';
import * as configCenter from '../src/plugins/config-center';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
  it('semantic-v4 媒体（append 的 audio_base64、init 的 {source:base64, data} WAV、fc=false 垫片 voice.*_base64）进 media.bin，events.jsonl 不内联', async () => {
    const { archive, root } = await setup();
    const b64 = (text: string): string => Buffer.from(text).toString('base64');
    const wav = b64('RIFF....WAVEfmt v4-ref-wav-bytes');
    const tts = b64('RIFF....WAVEfmt v4-tts-wav-bytes');
    const frames = [
      { type: 'input.append', input: { input_id: 'unit_001', audio_base64: b64('pcm-f32le-unit'), sample_rate: 16_000 } },
      {
        type: 'session.init',
        payload: {
          protocol_version: '4',
          system: { segments: [{ kind: 'text', text: '壳段' }, { kind: 'audio', audio: { source: 'base64', format: 'wav', data: wav } }] },
          tts_prompt_audio: { source: 'base64', format: 'wav', data: tts },
          system_prompt: '壳段',
          voice: { ref_audio_base64: b64('ref-float32'), tts_ref_audio_base64: b64('tts-float32') },
        },
      },
      // 非媒体的 data 键（没有 source:'base64'）照旧内联
      { type: 'response.unit.started', data: b64('not-media'), input_id: 'unit_001', unit_index: 0 },
    ];
    for (const frame of frames) archive.record('s1', 'model', 'in', frame, 1);
    await archive.flush('s1');
    const records = await rows(root);
    const journal = await readFile(path.join(root, 's1', 'events.jsonl'), 'utf8');
    for (const media of [b64('pcm-f32le-unit'), wav, tts, b64('ref-float32'), b64('tts-float32')]) expect(journal).not.toContain(media);
    expect(journal).toContain(b64('not-media'));
    expect(records[0]!.media.map((ref) => ref.path)).toEqual([['input', 'audio_base64']]);
    expect(records[1]!.media.map((ref) => ref.path)).toEqual([
      ['payload', 'system', 'segments', 1, 'audio', 'data'],
      ['payload', 'tts_prompt_audio', 'data'],
      ['payload', 'voice', 'ref_audio_base64'],
      ['payload', 'voice', 'tts_ref_audio_base64'],
    ]);
    expect(records[2]!.media).toEqual([]);
    for (const [i, record] of records.entries()) expect(await restoreArchivePayload(path.join(root, 's1'), record)).toEqual(frames[i]);
  });


    const root = await mkdtemp(path.join(tmpdir(), 'foreground-l0-'));
    dirs.push(root);
    const ctx = new Context();
    contexts.push(ctx);
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(configCenter);
    ctx.plugin(archivePlugin, { root });
    await ctx.start();
    for (let i = 0; i < 200 && ctx.get('foregroundArchive') === undefined; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    await ctx.foregroundArchive.flush();
    await ctx.foregroundArchive.flush();
    ctx.configCenter.set('foreground-archive', 'enabled', false);
    await ctx.foregroundArchive.flush();
  });

  it('remove() waits for pending writes, deletes only that session and ignores illegal ids', async () => {
    const { archive, root } = await setup();
    archive.record('s1', 'interaction', 'in', { type: 'audio.chunk', pcm16: Buffer.alloc(64).toString('base64') });
    archive.record('s2', 'interaction', 'in', { text: 'keep' });
    await archive.remove('s1');
    await expect(readFile(path.join(root, 's1', 'events.jsonl'), 'utf8')).rejects.toThrow();
    expect(archive.status('s1')).toEqual({ pendingBytes: 0 });
    await archive.remove('../s2');
    expect(await rows(root, 's2')).toHaveLength(1);
  });
