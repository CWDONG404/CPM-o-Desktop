/**
 * 卸载顺序与关库时机：
 * - createApp().stop()：插件按装载的逆序卸载，全部卸完才关库——每个插件 dispose 时库还开着、sqlite 服务还在
 *   （可选依赖 sqlite 的插件也能落最后一段），转写残段 / 未闭合的思考在卸载时落库；
 * - 不走 createApp 的 ctx.stop()：sqlite 先卸载，但关库推迟到这一轮卸载的同步部分之后，
 *   依赖它的插件（会话转写）卸载时照样能收束残段。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { createApp } from '../src';
import { SqliteService } from '../src/services/sqlite';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as transcriptPlugin from '../src/plugins/session-transcript';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-shutdown-'));
  tmpDirs.push(dir);
  return dir;
}

function transcriptRows(dbFile: string, sessionId: string): Array<{ role: string; text: string }> {
  const db = new Database(dbFile, { readonly: true });
  try {
    return db.prepare('SELECT role, text FROM session_transcript WHERE session_id = ? ORDER BY id').all(sessionId) as Array<{ role: string; text: string }>;
  } finally {
    db.close();
  }
}

/** 卸载探针：记下自己卸载时 sqlite 服务在不在、库开没开（可选依赖 sqlite，与 brain 等插件同形）。 */
function probe(name: string, log: Array<[string, boolean | undefined]>) {
  return {
    name,
    inject: { sqlite: { required: false } },
    apply(ctx: Context) {
      ctx.on('dispose', () => {
        log.push([name, (ctx.get('sqlite') as SqliteService | undefined)?.db.open]);
      });
    },
  };
}

describe('createApp().stop()：插件逆序卸载、最后关库', () => {
  it('每个插件卸载时库都还开着；转写残段与未闭合的思考在卸载时落库；stop 之后库已关', async () => {
    const dir = tempDir();
    const dbFile = path.join(dir, 'h.db');
    const log: Array<[string, boolean | undefined]> = [];
    const app = await createApp({
      dbPath: dbFile,
      pluginsDir: path.join(dir, 'no-plugins'),
      workspacesRoot: path.join(dir, 'ws'),
      pluginModules: [configCenterPlugin, probe('probe-first', log), transcriptPlugin, probe('probe-last', log)],
    });
    const sqlite = app.ctx.sqlite;
    const sessionId = 'sess_shutdown';
    app.ctx.sessionTranscript.observe(sessionId, { type: 'transcript.delta', role: 'assistant', text: '好，我帮你做一个接宝物的游戏。' });
    app.ctx.sessionTranscript.observe(sessionId, { type: 'transcript.think', phase: 'begin', text: '' });
    app.ctx.sessionTranscript.observe(sessionId, { type: 'transcript.think', phase: 'delta', text: '最后一段思考没有 end' });
    expect(transcriptRows(dbFile, sessionId)).toEqual([]);

    await app.stop();
    expect(log).toEqual([
      ['probe-last', true],
      ['probe-first', true],
    ]);
    expect(sqlite.db.open).toBe(false);
    // 两段同一毫秒开头时落库先后不定：按角色比
    expect(transcriptRows(dbFile, sessionId).sort((a, b) => a.role.localeCompare(b.role))).toEqual([
      { role: 'assistant', text: '好，我帮你做一个接宝物的游戏。' },
      { role: 'think', text: '最后一段思考没有 end' },
    ]);
  });
});

describe('单独的 ctx.stop()：关库推迟到卸载之后', () => {
  it('依赖 sqlite 的会话转写插件卸载时照样收束残段；本轮卸载跑完后库才关', async () => {
    const dir = tempDir();
    const dbFile = path.join(dir, 'h.db');
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: dbFile });
    ctx.plugin(transcriptPlugin);
    await ctx.start();
    const sqlite = ctx.sqlite;
    ctx.sessionTranscript.observe('sess_plain', { type: 'transcript.delta', role: 'assistant', text: '还没说完的一句' });
    await ctx.stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(sqlite.db.open).toBe(false);
    expect(transcriptRows(dbFile, 'sess_plain')).toEqual([{ role: 'assistant', text: '还没说完的一句' }]);
  });
});

describe('createApp().stop() 与 brain 卸载钩子', () => {
  /** 永不返回、也不理会取消信号的任务模型（停止只能靠宽限 / 卸载收口）。 */
  const stuckLlm: LlmClient = { chat: () => new Promise(() => {}) };
  /** brain 按真实装载顺序拉起，注入卡住的模型与很长的停止宽限（60s：落定只能来自卸载钩子）。 */
  const brainModule = {
    name: 'brain',
    inject: brainPlugin.inject,
    apply: (ctx: Context) => brainPlugin.apply(ctx, { llm: stuckLlm, cancelGraceMs: 60_000 }),
  };

  function taskRows(dbFile: string): Map<string, { status: string; cancel_reason: string | null }> {
    const db = new Database(dbFile, { readonly: true });
    try {
      const rows = db.prepare('SELECT id, status, cancel_reason FROM brain_tasks').all() as Array<{ id: string; status: string; cancel_reason: string | null }>;
      return new Map(rows.map((row) => [row.id, { status: row.status, cancel_reason: row.cancel_reason }]));
    } finally {
      db.close();
    }
  }

  it('停止中的任务按原停止原因落定、在跑的收口为 restart，都在关库之前落库（不等 60s 宽限）', async () => {
    const dir = tempDir();
    const dbFile = path.join(dir, 'h.db');
    const app = await createApp({
      dbPath: dbFile,
      pluginsDir: path.join(dir, 'no-plugins'),
      workspacesRoot: path.join(dir, 'ws'),
      pluginModules: [configCenterPlugin, brainModule],
    });
    const brain = app.ctx.brain;
    const stopping = brain.delegate('会被停下的任务');
    const running = brain.delegate('还在跑的任务');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(brain.cancel(stopping.id)).toBe(true);
    expect(taskRows(dbFile).get(stopping.id)?.status).toBe('cancelling');
    const startedAt = Date.now();
    await app.stop();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(app.ctx.sqlite?.db.open ?? false).toBe(false);
    const rows = taskRows(dbFile);
    expect(rows.get(stopping.id)).toEqual({ status: 'cancelled', cancel_reason: 'user_stop' });
    expect(rows.get(running.id)).toEqual({ status: 'failed', cancel_reason: 'restart' });
  });
});
