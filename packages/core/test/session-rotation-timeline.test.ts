/**
 * 会话切换 · 时间线读取：session_transcript（转写 / 键入 / 模型回复；思考不进）+ tool_call_log（排除后台自用；delegate_task 不出结果行）
 * + brain_tasks（窗内收尾的顶层任务结论）；按 ts 排序、同刻 用户→模型→工具→任务；id 游标读法不丢迟到的识别结果；无用户原话 → userLines=0。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { readTimeline, renderTimelineText } from '../src/plugins/session-rotation/timeline';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const T0 = 1_700_000_000_000;

async function db() {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  await ctx.start();
  contexts.push(ctx);
  return ctx.sqlite.db;
}

function seed(d: ReturnType<typeof import('better-sqlite3')>) {
  const transcript = d.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text) VALUES (?, ?, ?, ?, ?, ?)`);
  transcript.run('s1', 1, T0 + 10_000, 'user', 'asr', '周六想去杭州');
  transcript.run('s1', 2, T0 + 12_000, 'think', 'think', '用户要出行');
  transcript.run('s1', 3, T0 + 12_000, 'assistant', 'model', '好的，我查一下天气');
  transcript.run('s1', 4, T0 + 30_000, 'user', 'typed', '顺便查高铁');
  transcript.run('s1', 5, T0 + 31_000, 'system', 'notice', '报错');
  transcript.run('s2', 1, T0 + 10_000, 'user', 'asr', '别的会话');
  const tool = d.prepare(`INSERT INTO tool_call_log (session_id, tool_call_id, name, args_raw, result, status, duration_ms, created_at, close_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  tool.run('s1', 'tc1', 'web_search', '{"q":"杭州天气"}', '多云转晴 22 度', 'done', 1_500, T0 + 13_000, 'result');
  tool.run('s1', 'tc2', 'delegate_task', '{"message":"查高铁"}', '任务结论会由 brain_tasks 行承担', 'done', 20_000, T0 + 32_000, 'result');
  tool.run('s1', 'tc3', 'web_search', '{"q":"后台自用"}', '不该出现', 'done', 100, T0 + 14_000, 'background');
  tool.run('s1', 'tc4', 'show_card', '{}', null, 'pending', null, T0 + 40_000, null);
  const task = d.prepare(`INSERT INTO brain_tasks (id, session_id, request, mode, status, rounds, result, error, created_at, updated_at, parent_task_id) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`);
  task.run('task_a', 's1', '查高铁', 'default', 'done', '最早七点零五', null, T0 + 32_000, T0 + 50_000, null);
  task.run('task_b', 's1', '子任务', 'default', 'done', '不该出现', null, T0 + 32_000, T0 + 51_000, 'task_a');
  task.run('task_c', 's1', '还在跑', 'default', 'running', null, null, T0 + 32_000, T0 + 52_000, null);
  task.run('task_d', 's1', '失败的', 'default', 'failed', null, '网络不通', T0 + 32_000, T0 + 53_000, null);
}

describe('时间线读取', () => {
  it('窗口读：转写 / 键入 / 回复 / 工具调用与结果 / 任务结论按时间排序，思考与系统提示、后台自用调用、子任务不进', async () => {
    const d = await db();
    seed(d);
    let flushed: string | undefined;
    const timeline = readTimeline({ db: d, flush: (sessionId) => (flushed = sessionId) }, { sessionId: 's1', fromTs: T0, toTs: T0 + 60_000 });
    expect(flushed).toBe('s1');
    expect(timeline.userLines).toBe(2);
    expect(timeline.lastTranscriptId).toBe(5);
    expect(renderTimelineText(timeline.lines, T0).split('\n')).toEqual([
      '1. [00:10][用户语音转写] 周六想去杭州',
      '2. [00:12][模型回复] 好的，我查一下天气',
      '3. [00:13][工具调用] web_search({"q":"杭州天气"})',
      '4. [00:14][工具结果] web_search → 多云转晴 22 度',
      '5. [00:30][用户键入] 顺便查高铁',
      '6. [00:32][工具调用] delegate_task({"message":"查高铁"})',
      '7. [00:40][工具调用] show_card({})',
      '8. [00:50][后台任务 #task_a] 「查高铁」结论：最早七点零五',
      '9. [00:53][后台任务 #task_d] 「失败的」失败：网络不通',
    ]);
  });

  it('id 游标读法：切点之后按「行 id 之后」接着读，迟到的识别结果（ts 早于切点）也收；窗口按 ts 截止', async () => {
    const d = await db();
    seed(d);
    const first = readTimeline({ db: d }, { sessionId: 's1', fromTs: T0, toTs: T0 + 20_000 });
    expect(first.lines.map((line) => line.text)).toEqual(['周六想去杭州', '好的，我查一下天气', 'web_search({"q":"杭州天气"})', 'web_search → 多云转晴 22 度']);
    // 迟到的识别结果：说话时刻在切点之前，但现在才落库
    d.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text) VALUES ('s1', 6, ?, 'user', 'asr', '迟到的一句')`).run(T0 + 15_000);
    const delta = readTimeline({ db: d }, { sessionId: 's1', fromTs: T0 + 20_001, toTs: T0 + 60_000, afterTranscriptId: first.lastTranscriptId });
    expect(delta.lines.map((line) => line.text)).toContain('迟到的一句');
    expect(delta.lines.map((line) => line.text)).toContain('顺便查高铁');
    expect(delta.lines.map((line) => line.text)).not.toContain('周六想去杭州');
    expect(delta.lastTranscriptId).toBe(7);
  });

  it('没有任何用户原话 → userLines=0（切换记录据此标 transcriptMissing）；空窗口为空', async () => {
    const d = await db();
    d.prepare(`INSERT INTO session_transcript (session_id, seq, ts, role, source, text) VALUES ('s3', 1, ?, 'assistant', 'model', '只有我在说')`).run(T0 + 1_000);
    const timeline = readTimeline({ db: d }, { sessionId: 's3', fromTs: T0, toTs: T0 + 10_000 });
    expect(timeline.userLines).toBe(0);
    expect(timeline.lines).toHaveLength(1);
    expect(readTimeline({ db: d }, { sessionId: 'none', fromTs: T0, toTs: T0 + 10 })).toEqual({ lines: [], userLines: 0, lastTranscriptId: 0 });
  });
});
