/**
 * trace-log 流水账单测：
 * - compactTraceValue：敏感 key 打码 '***'（含嵌套）、字符串截 500、数组取前 20、深度收束；
 * - TraceLogService：开关 gate（developer.enabled && traceLog）、JSONL 行形状
 *   {ts,kind,summary,data}、AgentBus 全 topic 订阅落账、落盘内容已打码。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { compactTraceValue } from '../src/services/trace-log';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as traceLogPlugin from '../src/plugins/trace-log';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

async function createTestContext(dir: string): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(traceLogPlugin, { dir });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-trace-'));
  tmpDirs.push(dir);
  return dir;
}

/** 读当天流水账全部行（JSON 解析后）。 */
function readLines(ctx: Context): Array<Record<string, unknown>> {
  const file = ctx.traceLog.filePath();
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .trimEnd()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('compactTraceValue', () => {
  it('敏感 key（key/token/password/secret，大小写无关，含嵌套）整值打码 ***', () => {
    const out = compactTraceValue({
      api_key: 'sk-123456',
      Token: 'bearer-xyz',
      password: 'p@ss',
      mySecretThing: { deep: 'value' },
      normal: 'kept',
      nested: { access_token: 'abc', note: 'hello' },
    }) as Record<string, unknown>;
    expect(out.api_key).toBe('***');
    expect(out.Token).toBe('***');
    expect(out.password).toBe('***');
    expect(out.mySecretThing).toBe('***');
    expect(out.normal).toBe('kept');
    expect((out.nested as Record<string, unknown>).access_token).toBe('***');
    expect((out.nested as Record<string, unknown>).note).toBe('hello');
  });

  it('长字符串截 500 并标注原长；短字符串原样', () => {
    const long = 'x'.repeat(1_234);
    expect(compactTraceValue(long)).toBe(`${'x'.repeat(500)}…(1234)`);
    expect(compactTraceValue('short')).toBe('short');
  });

  it('数组取前 20 项，项内容同样收束', () => {
    const arr = Array.from({ length: 50 }, (_, i) => ({ index: i, blob: 'y'.repeat(600) }));
    const out = compactTraceValue(arr) as Array<Record<string, unknown>>;
    expect(out).toHaveLength(20);
    expect(out[0]!.index).toBe(0);
    expect(String(out[0]!.blob)).toContain('…(600)');
  });

  it('递归深度收束到 3 层（更深原样透传，不再打码/截断）', () => {
    const value = { l1: { l2: { l3: { l4: { api_key: 'raw', text: 'z'.repeat(600) } } } } };
    const out = compactTraceValue(value) as Record<string, unknown>;
    const l4 = ((((out.l1 as Record<string, unknown>).l2 as Record<string, unknown>).l3 as Record<string, unknown>)
      .l4 as Record<string, unknown>);
    // depth > 3 的对象整体透传（与被移植的 trace.ts 行为一致）
    expect(l4.api_key).toBe('raw');
    expect(l4.text).toBe('z'.repeat(600));
    // 原对象不被修改
    expect(value.l1.l2.l3.l4.api_key).toBe('raw');
  });
});

describe('TraceLogService', () => {
  it('默认关闭：append 不落盘；打开 developer.enabled 后落 {ts,kind,summary,data} 且已打码', async () => {
    const dir = makeTmpDir();
    const ctx = await createTestContext(dir);

    ctx.traceLog.append('probe', '默认关闭不应写入');
    expect(readLines(ctx)).toHaveLength(0);

    ctx.configCenter.set('developer', 'enabled', true);
    ctx.traceLog.append('tool.call', '调用了工具', { name: 'shell', api_key: 'sk-leak', args: 'a'.repeat(700) });
    const lines = readLines(ctx);
    expect(lines).toHaveLength(1);
    const entry = lines[0]!;
    expect(entry.kind).toBe('tool.call');
    expect(entry.summary).toBe('调用了工具');
    expect(String(entry.ts)).toMatch(/^\d{2}:\d{2}:\d{2}\.\d{3}$/);
    const data = entry.data as Record<string, unknown>;
    expect(data.api_key).toBe('***');
    expect(String(data.args)).toContain('…(700)');
    // 落盘内容绝不含原始密钥
    expect(fs.readFileSync(ctx.traceLog.filePath(), 'utf-8')).not.toContain('sk-leak');

    // traceLog 子开关关闭后不再写
    ctx.configCenter.set('developer', 'traceLog', false);
    ctx.traceLog.append('probe', '子开关关闭');
    expect(readLines(ctx)).toHaveLength(1);
  });

  it('AgentBus 全 topic 订阅落账：publish 即出一行 kind=bus.<topic>', async () => {
    const dir = makeTmpDir();
    const ctx = await createTestContext(dir);
    ctx.configCenter.set('developer', 'enabled', true);

    ctx.bus.publish({ topic: 'brain.task.done', priority: 1, summary: '任务完成', source: 'brain' });
    // 总线投递是微任务异步，让一拍
    await new Promise((resolve) => setImmediate(resolve));

    const lines = readLines(ctx);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.kind).toBe('bus.brain.task.done');
    expect(lines[0]!.summary).toBe('任务完成');
    expect((lines[0]!.data as Record<string, unknown>).topic).toBe('brain.task.done');
  });
});
