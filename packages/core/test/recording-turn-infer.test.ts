/**
 * 老录音按 wire 台账推回合号（recording/turn-infer.ts + RecordingCenter.listUtterances 读时标注，不写库）：
 * - 用户 10-04 那场（packages/protocol/test-fixtures/session-981b43ae.json，只读导出的 utterances + O5 台账原行）：
 *   53 行助手段推出 6 个回合（19/5/5/10/3/11 行），轮界与台账 6 个 turn_eos 对上，回合号与浏览器帧上交互桥的 turn 一致；
 * - 构造：上一轮 turn_eos 紧接下一轮、unit 连续 → 两个回合；slot_eos 后直接 listen（让位）也是轮界；打断后的残留不算；
 * - 推不出：没有台账 / 脏行 / 表缺失 → turn 保持 null、不抛错；新录音（带 turn）不查台账；同一批行第二次走缓存；
 *   台账查询走 idx_wire_events_order。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { UtteranceItem } from '@cpmo/protocol';
import fixture from '../../protocol/test-fixtures/session-981b43ae.json';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as recordingPlugin from '../src/plugins/recording';
import { LEDGER_SPOKEN_SQL, assignTurns, inferTurnsFromLedger, ledgerSegments, type LedgerRow } from '../src/plugins/recording/turn-infer';

const contexts: Context[] = [];
const roots: string[] = [];
const tick = () => new Promise((resolve) => setImmediate(resolve));

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function createCtx(): Promise<Context> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-turn-infer-'));
  roots.push(root);
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(recordingPlugin, { recordingsRoot: root });
  await tick();
  contexts.push(ctx);
  return ctx;
}

interface FixtureUtterance { id: string; role: string; startedAt: number; durationMs: number; text: string; textSource: string; unitFrom: number | null; unitTo: number | null }
interface FixtureLedger { generation: number; ordinal: number; direction: string; eventType: string; eventJson: string; unitIndex: number | null; createdAt: number }

function insertUtterances(ctx: Context, sessionId: string, rows: ReadonlyArray<FixtureUtterance & { turn?: number | null }>): void {
  const insert = ctx.sqlite.db.prepare(
    `INSERT INTO utterances (id, session_id, role, started_at, duration_ms, audio_path, text, text_source, unit_from, unit_to, turn, created_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
  );
  for (const row of rows) insert.run(row.id, sessionId, row.role, row.startedAt, row.durationMs, row.text, row.textSource, row.unitFrom, row.unitTo, row.turn ?? null, row.startedAt);
}

/** 同一个库里放多场：行 id 加会话前缀（utterances.id 是主键）。 */
const renamed = (prefix: string, rows: readonly FixtureUtterance[]) => rows.map((row) => ({ ...row, id: `${prefix}-${row.id}` }));

function insertLedger(ctx: Context, sessionId: string, rows: readonly FixtureLedger[]): void {
  const insert = ctx.sqlite.db.prepare(
    `INSERT INTO wire_events (session_id, generation, ordinal, direction, event_type, event_json, unit_index, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
  );
  for (const row of rows) insert.run(sessionId, row.generation, row.ordinal, row.direction, row.eventType, row.eventJson, row.unitIndex, row.createdAt);
}

const utterances = fixture.utterances as FixtureUtterance[];
const o5Spoken = fixture.o5Spoken as FixtureLedger[];
const SID = fixture.coreSessionId;
const assistantTurns = (items: UtteranceItem[]) => items.filter((item) => item.role === 'assistant').map((item) => item.turn);

describe('用户这场：按台账推回合号', () => {
  it('53 行助手段推出 6 个回合（19/5/5/10/3/11 行），与夹具里记的推断结果一致；用户行不标', async () => {
    const ctx = await createCtx();
    insertUtterances(ctx, SID, utterances);
    insertLedger(ctx, SID, o5Spoken);
    const items = ctx.recording.listUtterances(SID);
    const turns = assistantTurns(items);
    expect(turns).toHaveLength(53);
    expect(turns.every((turn) => typeof turn === 'number')).toBe(true);
    const counts = [1, 2, 3, 4, 5, 6].map((turn) => turns.filter((value) => value === turn).length);
    expect(counts).toEqual([19, 5, 5, 10, 3, 11]);
    expect(items.filter((item) => item.role === 'user').every((item) => item.turn === null)).toBe(true);
    expect(Object.fromEntries(items.filter((item) => item.role === 'assistant').map((item) => [item.id, item.turn]))).toEqual(fixture.inferredTurns);
    // 读时标注，不写库
    const stored = ctx.sqlite.db.prepare('SELECT COUNT(*) AS n FROM utterances WHERE session_id = ? AND turn IS NOT NULL').get(SID) as { n: number };
    expect(stored.n).toBe(0);
  });

  it('轮界与台账 6 个 turn_eos 对上：每个回合的最后一行起于它的 turn_eos 之前，下一回合的第一行起于它之后', () => {
    const turnEos = o5Spoken.filter((row) => row.eventType === 'response.spoken.end' && JSON.parse(row.eventJson).reason === 'turn_eos').map((row) => row.createdAt);
    expect(turnEos).toHaveLength(6);
    const assistant = utterances.filter((row) => row.role === 'assistant');
    const turnOf = (row: FixtureUtterance) => (fixture.inferredTurns as Record<string, number>)[row.id]!;
    turnEos.forEach((at, index) => {
      const turn = index + 1;
      const rows = assistant.filter((row) => turnOf(row) === turn);
      expect(Math.max(...rows.map((row) => row.startedAt))).toBeLessThanOrEqual(at);
      const next = assistant.filter((row) => turnOf(row) === turn + 1);
      if (next.length > 0) expect(Math.min(...next.map((row) => row.startedAt))).toBeGreaterThan(at);
    });
  });

  it('回合号与浏览器帧上交互桥的 turn 完全一致（48 帧助手文字）', () => {
    const turns = fixture.inferredTurns as Record<string, number>;
    let compared = 0;
    for (const record of fixture.interactionDeltas as Array<{ eventJson: string; createdAt: number }>) {
      const frame = JSON.parse(record.eventJson) as { role: string; text: string; turn?: number };
      if (frame.role !== 'assistant') continue;
      const row = utterances.find((item) => item.role === 'assistant' && item.text === frame.text && Math.abs(item.startedAt - record.createdAt) < 50);
      expect(row, frame.text).toBeDefined();
      expect(turns[row!.id]).toBe(frame.turn);
      compared += 1;
    }
    expect(compared).toBe(48);
  });
});

/** 构造台账：每拍（unit）一组事件，at 为毫秒。 */
function ledgerOf(units: Array<{ at: number; text?: string; audio?: boolean; end: string; residual?: boolean }>): LedgerRow[] {
  const rows: LedgerRow[] = [];
  units.forEach((unit, index) => {
    if (unit.text !== undefined) {
      rows.push({ event_type: 'response.spoken.delta', event_json: JSON.stringify({ type: 'response.spoken.delta', text: unit.text, unit_index: index }), created_at: unit.at });
      if (unit.residual === true) rows.push({ event_type: 'bridge.residual_dropped', event_json: '{}', created_at: unit.at });
    }
    if (unit.audio !== false) {
      rows.push({ event_type: 'response.spoken.delta', event_json: JSON.stringify({ type: 'response.spoken.delta', text: '', audio: { __media: true }, unit_index: index }), created_at: unit.at + 50 });
      if (unit.residual === true) rows.push({ event_type: 'bridge.residual_dropped', event_json: '{}', created_at: unit.at + 50 });
    }
    rows.push({ event_type: 'response.spoken.end', event_json: JSON.stringify({ type: 'response.spoken.end', reason: unit.end, unit_index: index }), created_at: unit.at + 60 });
  });
  return rows;
}

describe('构造用例：轮界', () => {
  it('上一轮 turn_eos 紧接下一轮、unit 连续 → 两个回合（unit 连续启发式会并错，这里不会）', () => {
    const ledger = ledgerOf([
      { at: 1_000, text: '好的，', end: 'slot_eos' },
      { at: 2_000, text: '我去查。', end: 'turn_eos' },
      { at: 3_000, text: '查到了，', end: 'slot_eos' },
      { at: 4_000, end: 'turn_eos' },
    ]);
    const rows = [
      { id: 'a', startedAt: 1_002, text: '好的，' },
      { id: 'b', startedAt: 2_001, text: '我去查。' },
      { id: 'c', startedAt: 3_003, text: '查到了，' },
      { id: 'd', startedAt: 4_051, text: '' },
    ];
    expect([...assignTurns(rows, ledgerSegments(ledger))]).toEqual([['a', 1], ['b', 1], ['c', 2], ['d', 2]]);
  });

  it('slot_eos 之后直接 listen（让位）也是轮界；之后再开口是新回合；listen 空拍不开回合', () => {
    const ledger = ledgerOf([
      { at: 1_000, text: '我先讲讲', end: 'slot_eos' },
      { at: 2_000, audio: false, end: 'listen' },
      { at: 3_000, audio: false, end: 'listen' },
      { at: 4_000, text: '你说。', end: 'turn_eos' },
    ]);
    const segments = ledgerSegments(ledger);
    expect(segments.map((segment) => [segment.text, segment.turn])).toEqual([['我先讲讲', 1], ['你说。', 2]]);
  });

  it('打断后的残留（其后紧跟 bridge.residual_dropped）不算：不开回合、不进段文字；打断时提前收的行按前缀认', () => {
    const ledger = ledgerOf([
      { at: 1_000, text: '这是一段很长的', end: 'slot_eos' },
      { at: 2_000, text: '残留的话', end: 'slot_eos', residual: true },
      { at: 3_000, text: '还是残留', end: 'turn_eos', residual: true },
      { at: 4_000, text: '你想问什么？', end: 'turn_eos' },
    ]);
    const segments = ledgerSegments(ledger);
    expect(segments.map((segment) => [segment.text, segment.turn])).toEqual([['这是一段很长的', 1], ['你想问什么？', 2]]);
    // 打断时提前收的行（只有段的前半）按前缀认到同一段
    expect([...assignTurns([{ id: 'x', startedAt: 1_001, text: '这是一段' }], segments)]).toEqual([['x', 1]]);
  });

  it('同一毫秒里相邻两段（追帧突发）：按文字认，不按谁更近；窗口外不认', () => {
    const segments = [
      { at: 5_000, text: '上一轮最后一句。', turn: 3 },
      { at: 5_000, text: '下一轮第一句', turn: 4 },
    ];
    const turns = assignTurns(
      [
        { id: 'p', startedAt: 5_000, text: '上一轮最后一句。' },
        { id: 'q', startedAt: 5_000, text: '下一轮第一句' },
        { id: 'far', startedAt: 9_000, text: '下一轮第一句' },
      ],
      segments,
    );
    expect([...turns]).toEqual([['p', 3], ['q', 4]]);
  });
});

describe('推不出：不报错、不变慢', () => {
  const rows = utterances.slice(0, 6);

  it('没有台账 → turn 全是 null；脏行跳过；表缺失返回空表', async () => {
    const ctx = await createCtx();
    insertUtterances(ctx, 'sess_no_ledger', renamed('n', rows));
    expect(assistantTurns(ctx.recording.listUtterances('sess_no_ledger')).every((turn) => turn === null)).toBe(true);
    insertUtterances(ctx, 'sess_dirty', renamed('d', rows));
    insertLedger(ctx, 'sess_dirty', [{ generation: 1, ordinal: 1, direction: 'down', eventType: 'response.spoken.delta', eventJson: '{not json', unitIndex: 0, createdAt: rows[1]!.startedAt }]);
    expect(assistantTurns(ctx.recording.listUtterances('sess_dirty')).every((turn) => turn === null)).toBe(true);
    ctx.sqlite.db.exec('ALTER TABLE wire_events RENAME TO wire_events_gone');
    expect(inferTurnsFromLedger(ctx.sqlite.db, 'sess_dirty', [{ id: 'x', startedAt: 0, text: '' }]).size).toBe(0);
  });

  it('新录音（每行带 turn）不查台账，原值照给；同一批老行第二次走缓存（台账之后被清理也不变）', async () => {
    const ctx = await createCtx();
    insertUtterances(ctx, 'sess_new', renamed('w', rows).map((row) => ({ ...row, turn: row.role === 'assistant' ? 7 : null })));
    insertLedger(ctx, 'sess_new', o5Spoken);
    expect(assistantTurns(ctx.recording.listUtterances('sess_new')).every((turn) => turn === 7)).toBe(true);

    insertUtterances(ctx, SID, utterances);
    insertLedger(ctx, SID, o5Spoken);
    const first = assistantTurns(ctx.recording.listUtterances(SID));
    ctx.sqlite.db.prepare('DELETE FROM wire_events WHERE session_id = ?').run(SID);
    expect(assistantTurns(ctx.recording.listUtterances(SID))).toEqual(first);
  });

  it('台账查询走索引（单场一次，按 session_id 查 idx_wire_events_order，不全表扫）', async () => {
    const ctx = await createCtx();
    const plan = ctx.sqlite.db.prepare(`EXPLAIN QUERY PLAN ${LEDGER_SPOKEN_SQL}`).all(SID) as Array<{ detail: string }>;
    const details = plan.map((step) => step.detail).join(' | ');
    expect(details).toMatch(/USING (COVERING )?INDEX idx_wire_events_(order|type)/);
    expect(details).not.toMatch(/SCAN wire_events(?! USING)/);
  });
});
