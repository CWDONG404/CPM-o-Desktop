/**
 * 会话切换对 session-transcript 的两处补充：flush 落库未收束段落但不关门；按时刻范围读；写行带代次（sessionRotation 缺席 = 1）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import * as transcriptPlugin from '../src/plugins/session-transcript';
import type { SessionRotationCenter } from '../src/plugins/session-rotation';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});
const tick = () => new Promise((resolve) => setImmediate(resolve));

interface Row {
  seq: number;
  ts: number;
  role: string;
  text: string;
  generation: number;
}

async function createCenter(generationOf?: () => number) {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  if (generationOf !== undefined) ctx.provide('sessionRotation', { generationOf } as unknown as SessionRotationCenter);
  ctx.plugin(transcriptPlugin);
  await tick();
  if (!ctx.sessionTranscript) throw new Error('plugin failed to load');
  contexts.push(ctx);
  const rows = (sessionId: string): Row[] =>
    ctx.sqlite.db.prepare('SELECT seq, ts, role, text, generation FROM session_transcript WHERE session_id = ? ORDER BY id').all(sessionId) as Row[];
  return { ctx, rows };
}

describe('session-transcript · flush / 范围读 / 代次', () => {
  it('flush 把未收束的段落落库但不关门：之后的帧照常聚合；endSession 才关门', async () => {
    const { ctx, rows } = await createCenter();
    const center = ctx.sessionTranscript;
    center.observe('s1', { type: 'transcript.delta', role: 'assistant', text: '你好' });
    expect(rows('s1')).toHaveLength(0);
    center.flush('s1');
    expect(rows('s1').map((row) => row.text)).toEqual(['你好']);
    center.observe('s1', { type: 'transcript.delta', role: 'assistant', text: '再见' });
    center.flush('s1');
    expect(rows('s1').map((row) => row.text)).toEqual(['你好', '再见']);
    center.flush('s1'); // 没有未收束段：无事发生
    center.flush(undefined);
    expect(rows('s1')).toHaveLength(2);
    center.endSession('s1');
    center.observe('s1', { type: 'transcript.delta', role: 'assistant', text: '迟到' });
    center.flush('s1');
    expect(rows('s1')).toHaveLength(2);
  });

  it('按时刻范围读（闭区间，按 ts 升序）；代次缺省 1', async () => {
    const { ctx, rows } = await createCenter();
    const center = ctx.sessionTranscript;
    center.observe('s2', { type: 'transcript.delta', role: 'user', source: 'typed', text: '第一句' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const middle = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    center.observe('s2', { type: 'transcript.delta', role: 'user', source: 'typed', text: '第二句' });
    expect(rows('s2').map((row) => row.generation)).toEqual([1, 1]);
    const late = center.listByTs('s2', middle, Date.now() + 1_000);
    expect(late.map((item) => item.text)).toEqual(['第二句']);
    expect(center.listByTs('s2', 0, Date.now() + 1_000).map((item) => item.text)).toEqual(['第一句', '第二句']);
    expect(transcriptPlugin.listSessionTranscriptByTs(ctx.sqlite.db, 's2', 0, 1)).toEqual([]);
  });

  it('写行带当前代次（取自 sessionRotation.generationOf）', async () => {
    const { ctx, rows } = await createCenter(() => 3);
    ctx.sessionTranscript.observe('s3', { type: 'transcript.delta', role: 'user', source: 'typed', text: '第三代' });
    expect(rows('s3')).toMatchObject([{ text: '第三代', generation: 3 }]);
  });
});
