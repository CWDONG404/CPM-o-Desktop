/**
 * toolflow 中心单测：拓扑排序 + 环检测报错、tool 节点经大脑工具面执行、
 * condition（jsonpath-lite 取值+比较）分支跳过、parallel 并发（Promise.all）、
 * 节点级失败策略 fail-fast|continue、节点结果上 AgentBus topic 'toolflow'。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import type { BusMessage } from '@cpmo/protocol';
import { BUS_TOPIC_TOOLFLOW, MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as toolflowPlugin from '../src/plugins/toolflow';
import { compareValues, jsonPathGet, topoSort, type ToolFlowInput } from '../src/plugins/toolflow';

const contexts: Context[] = [];

async function createCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { tavily: null });
  ctx.plugin(toolflowPlugin);
  await ctx.start();
  contexts.push(ctx);
  // 测试工具：回显 args.value（与内置工具同一暴露方式——brain 工具面）
  ctx.brain.toolExecutor.register({
    definition: { type: 'function', function: { name: 'emit', description: '回显 value', parameters: { type: 'object' } } },
    execute: async (args) => ({ spoken: String((args as { value?: unknown }).value ?? '') }),
  });
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

const flushBus = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('jsonpath-lite 与拓扑排序', () => {
  it('jsonPathGet 支持 $.a.b / 数组下标 / 括号键；缺路径返回 undefined', () => {
    const root = { a: { b: [{ c: 7 }, { c: 8 }] }, '中-键': 'ok' };
    expect(jsonPathGet(root, '$.a.b[1].c')).toBe(8);
    expect(jsonPathGet(root, 'a.b[0].c')).toBe(7);
    expect(jsonPathGet(root, "$['中-键']")).toBe('ok');
    expect(jsonPathGet(root, '$.a.nope.deep')).toBeUndefined();
    expect(() => jsonPathGet(root, '$.a..b')).toThrow(/非法 jsonpath/);
  });

  it('compareValues 全算子', () => {
    expect(compareValues('eq', 'hi', 'hi')).toBe(true);
    expect(compareValues('ne', 1, 2)).toBe(true);
    expect(compareValues('gt', '5', 3)).toBe(true);
    expect(compareValues('gte', 3, 3)).toBe(true);
    expect(compareValues('lt', 2, 3)).toBe(true);
    expect(compareValues('lte', 'abc', 3)).toBe(false); // NaN 恒 false
    expect(compareValues('exists', 0, undefined)).toBe(true);
    expect(compareValues('exists', undefined, undefined)).toBe(false);
    expect(compareValues('contains', '你好世界', '世界')).toBe(true);
    expect(compareValues('contains', [1, 2], 2)).toBe(true);
  });

  it('拓扑排序：环检测报错、引用缺失报错、id 重复报错', async () => {
    const ctx = await createCtx();
    const cyclic: ToolFlowInput = {
      id: 'f-cycle',
      name: '有环',
      entry: 'a',
      nodes: [
        { id: 'a', kind: 'tool', tool: 'emit', next: ['b'] },
        { id: 'b', kind: 'tool', tool: 'emit', next: ['a'] },
      ],
    };
    expect(() => ctx.toolflow.register(cyclic)).toThrow(/存在环/);
    expect(() =>
      topoSort([{ id: 'a', kind: 'tool', tool: 'emit', args: {}, next: ['ghost'], onError: 'fail-fast' }]),
    ).toThrow(/引用缺失/);
    expect(() =>
      ctx.toolflow.register({
        id: 'f-dup',
        name: '重复 id',
        entry: 'a',
        nodes: [
          { id: 'a', kind: 'tool', tool: 'emit' },
          { id: 'a', kind: 'tool', tool: 'emit' },
        ],
      }),
    ).toThrow(/id 重复/);
    expect(() =>
      ctx.toolflow.register({ id: 'f-entry', name: '入口缺失', entry: 'nope', nodes: [{ id: 'a', kind: 'tool', tool: 'emit' }] }),
    ).toThrow(/入口节点不存在/);
  });
});

describe('DAG 执行', () => {
  it('tool → condition(true) → tool 顺序执行，节点结果上 topic toolflow', async () => {
    const ctx = await createCtx();
    const seen: BusMessage[] = [];
    ctx.bus.subscribe(BUS_TOPIC_TOOLFLOW, (message) => seen.push(message), { subscriber: 'test:toolflow' });
    ctx.toolflow.register({
      id: 'f1',
      name: '直线流',
      entry: 'a',
      nodes: [
        { id: 'a', kind: 'tool', tool: 'emit', args: { value: 'hi' }, next: ['check'] },
        { id: 'check', kind: 'condition', path: '$.nodes.a.spoken', op: 'eq', value: 'hi', next: ['b'] },
        { id: 'b', kind: 'tool', tool: 'emit', args: { value: 'done' } },
      ],
    });
    const run = await ctx.toolflow.run('f1');
    expect(run.status).toBe('done');
    expect(run.results.map((r) => [r.nodeId, r.status])).toEqual([
      ['a', 'ok'],
      ['check', 'ok'],
      ['b', 'ok'],
    ]);
    expect(run.results[1]?.passed).toBe(true);
    expect(run.results[2]?.spoken).toBe('done');
    await flushBus();
    expect(seen).toHaveLength(4); // 3 节点 + 1 收尾
    expect(seen[3]?.summary).toContain('完成');
  });

  it('condition 不通过 → 下游 skipped；input 段可取值', async () => {
    const ctx = await createCtx();
    ctx.toolflow.register({
      id: 'f2',
      name: '条件分支',
      entry: 'check',
      nodes: [
        { id: 'check', kind: 'condition', path: '$.input.threshold', op: 'gt', value: 10, next: ['b'] },
        { id: 'b', kind: 'tool', tool: 'emit', args: { value: 'unreachable' } },
      ],
    });
    const run = await ctx.toolflow.run('f2', { input: { threshold: 3 } });
    expect(run.status).toBe('done');
    expect(run.results.map((r) => [r.nodeId, r.status])).toEqual([
      ['check', 'ok'],
      ['b', 'skipped'],
    ]);
    expect(run.results[0]?.passed).toBe(false);
  });

  it('parallel 直接后继 Promise.all 并发执行（串行会死锁）', async () => {
    const ctx = await createCtx();
    let started = 0;
    let release: (() => void) | null = null;
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'barrier', description: '两路会师', parameters: { type: 'object' } } },
      async execute() {
        started += 1;
        if (started === 2) {
          release?.();
          return { spoken: 'second' };
        }
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { spoken: 'first' };
      },
    });
    ctx.toolflow.register({
      id: 'f3',
      name: '并发',
      entry: 'p',
      nodes: [
        { id: 'p', kind: 'parallel', next: ['x', 'y'] },
        { id: 'x', kind: 'tool', tool: 'barrier', next: ['tail'] },
        { id: 'y', kind: 'tool', tool: 'barrier' },
        { id: 'tail', kind: 'tool', tool: 'emit', args: { value: 'after-join' } },
      ],
    });
    const run = await ctx.toolflow.run('f3');
    expect(run.status).toBe('done');
    const byId = new Map(run.results.map((r) => [r.nodeId, r]));
    expect(byId.get('x')?.status).toBe('ok');
    expect(byId.get('y')?.status).toBe('ok');
    expect(byId.get('tail')?.status).toBe('ok'); // 并发后继的下游回主拓扑循环推进
    expect(started).toBe(2);
  });

  it('失败策略：fail-fast 中止整流（下游 skipped、run failed）；continue 继续走', async () => {
    const ctx = await createCtx();
    const failFast: ToolFlowInput = {
      id: 'f4',
      name: '快停',
      entry: 'bad',
      nodes: [
        { id: 'bad', kind: 'tool', tool: 'no_such_tool', next: ['after'] },
        { id: 'after', kind: 'tool', tool: 'emit', args: { value: 'x' } },
      ],
    };
    ctx.toolflow.register(failFast);
    const run1 = await ctx.toolflow.run('f4');
    expect(run1.status).toBe('failed');
    expect(run1.results.map((r) => [r.nodeId, r.status])).toEqual([
      ['bad', 'failed'],
      ['after', 'skipped'],
    ]);

    ctx.toolflow.register({
      ...failFast,
      id: 'f5',
      nodes: [
        { id: 'bad', kind: 'tool', tool: 'no_such_tool', onError: 'continue', next: ['after'] },
        { id: 'after', kind: 'tool', tool: 'emit', args: { value: 'x' } },
      ],
    });
    const run2 = await ctx.toolflow.run('f5');
    expect(run2.status).toBe('done');
    expect(run2.results.map((r) => [r.nodeId, r.status])).toEqual([
      ['bad', 'failed'],
      ['after', 'ok'],
    ]);
  });

  it('大脑缺席时 tool 节点折叠为 failed（不抛错）', async () => {
    const ctx = new Context();
    ctx.plugin(SqliteService, { path: MEMORY_DB });
    ctx.plugin(AgentBusService);
    ctx.plugin(toolflowPlugin);
    await ctx.start();
    contexts.push(ctx);
    ctx.toolflow.register({ id: 'f6', name: '无脑', entry: 'a', nodes: [{ id: 'a', kind: 'tool', tool: 'emit' }] });
    const run = await ctx.toolflow.run('f6');
    expect(run.status).toBe('failed');
    expect(run.results[0]?.error).toContain('大脑缺席');
  });
});
