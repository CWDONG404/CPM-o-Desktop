/**
 * 八中心工具面单测（§3/§6）：全部工具注册进 BrainToolExecutor 且带 zod schema
 * 校验（坏参数折叠为 [参数错误] 回填）、服务缺席折叠、web_search 免 key 兜底
 * 恒可用（零 key 走 AnySearch；全链失败优雅折叠不报错）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmChatResponse, LlmClient, LlmMessage } from '../src/plugins/brain';

class SilentLlm implements LlmClient {
  async chat(_messages: LlmMessage[]): Promise<LlmChatResponse> {
    return { content: '一句话结论', toolCalls: [] };
  }
}

const contexts: Context[] = [];
let savedTavilyKey: string | undefined;

beforeEach(() => {
  savedTavilyKey = process.env.TAVILY_API_KEY;
  delete process.env.TAVILY_API_KEY;
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const ctx of contexts.splice(0)) await ctx.stop();
  if (savedTavilyKey !== undefined) process.env.TAVILY_API_KEY = savedTavilyKey;
});

async function buildCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, { llm: new SilentLlm() });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const TOOL_CONTEXT = { taskId: 'task_test' };

describe('brain 八中心工具面', () => {
  it('全部工具注册进 BrainToolExecutor，定义为 OpenAI function-calling 形状', async () => {
    const ctx = await buildCtx();
    const definitions = ctx.brain.toolExecutor.definitions();
    const names = definitions.map((tool) => tool.function.name);
    for (const expected of [
      'shell',
      'run_agent',
      'search_memory',
      'todo_upsert',
      'todo_list',
      'cron_schedule',
      'note_save',
      'memory_l1_update',
      'web_search',
    ]) {
      expect(names).toContain(expected);
    }
    for (const definition of definitions) {
      expect(definition.type).toBe('function');
      expect(definition.function.parameters).toMatchObject({ type: 'object' });
    }
  });

  it('服务缺席时枚举工具可用性不触发 Cordis 未注册属性告警', async () => {
    const ctx = await buildCtx();
    // Cordis 经 internal/warning 事件报「property X is not registered」（不走 logger.warn），在这里听
    const warnings: string[] = [];
    ctx.on('internal/warning', (error: Error) => {
      warnings.push(error.message);
    });

    ctx.brain.toolExecutor.listTools();

    expect(warnings.filter((warning) => /property (search|todo|cron|notes) is not registered/.test(warning))).toEqual([]);
  });

  it('zod schema 校验：坏参数折叠为 [参数错误] 回填，不打断循环', async () => {
    const ctx = await buildCtx();
    // memory_l1_update：kind 不在枚举内
    const badKind = await ctx.brain.toolExecutor.execute(
      'memory_l1_update',
      JSON.stringify({ kind: 'no_such_layer', key: 'k', value: 'v' }),
      TOOL_CONTEXT,
    );
    expect(badKind.spoken).toContain('[参数错误] memory_l1_update');
    // web_search：缺 query（schema 先挡，不发网络请求）
    const badQuery = await ctx.brain.toolExecutor.execute('web_search', '{}', TOOL_CONTEXT);
    expect(badQuery.spoken).toContain('[参数错误] web_search');
    // 非法 JSON 参数
    const badJson = await ctx.brain.toolExecutor.execute('memory_l1_update', 'not-json', TOOL_CONTEXT);
    expect(badJson.spoken).toContain('[参数错误]');
  });

  it('memory_l1_update 写长期记忆事件（新参数 + 旧 L1 参数兼容）；服务缺席的工具折叠为"缺席"说明', async () => {
    const ctx = await buildCtx();
    const ok = await ctx.brain.toolExecutor.execute(
      'memory_l1_update',
      JSON.stringify({ kind: 'task', title: '提交周报', summary: '周五前把周报发给主管。' }),
      TOOL_CONTEXT,
    );
    expect(ok.spoken).toContain('长期记忆已记下');
    expect(ok.spoken).toContain('提交周报');
    expect(ok.spoken).toContain('（open）'); // task 默认 open
    // 同标题再记一次 = 原地更新
    await ctx.brain.toolExecutor.execute(
      'memory_l1_update',
      JSON.stringify({ kind: 'task', title: '提交周报', summary: '周报已发。', status: 'completed' }),
      TOOL_CONTEXT,
    );
    // 旧 L1 参数形状映射成事实
    const legacy = await ctx.brain.toolExecutor.execute(
      'memory_l1_update',
      JSON.stringify({ kind: 'user_profile', key: '称呼', value: '水苏' }),
      TOOL_CONTEXT,
    );
    expect(legacy.spoken).toContain('长期记忆已记下');
    const events = ctx.memory.events();
    expect(events).toHaveLength(2);
    expect(events.find((event) => event.title === '提交周报')).toMatchObject({ status: 'completed', summary: '周报已发。' });
    expect(events.find((event) => event.title === '称呼')).toMatchObject({ kind: 'fact', summary: '水苏' });
    // todo / cron / notes / search 插件未装配 → 缺席折叠（不抛错）
    for (const [name, args] of [
      ['todo_list', '{}'],
      ['todo_upsert', JSON.stringify({ title: 't' })],
      ['cron_schedule', JSON.stringify({ expr: '* * * * *', prompt: 'p' })],
      ['note_save', JSON.stringify({ title: 't', body: 'b' })],
      ['search_memory', JSON.stringify({ query: 'q' })],
    ] as const) {
      const result = await ctx.brain.toolExecutor.execute(name, args, TOOL_CONTEXT);
      expect(result.spoken).toContain('缺席');
    }
  });

  it('web_search 零 key 恒可用：availability ok（免 key 兜底）；全链失败优雅折叠不抛错', async () => {
    const ctx = await buildCtx();
    const info = ctx.brain.toolExecutor.listTools().find((item) => item.name === 'web_search')!;
    expect(info.availability.status).toBe('ok');
    expect(info.availability.detail).toContain('免 key');
    // 零 key → 链中只剩 AnySearch；请求失败折叠为「没有搜到」说明（不打断 ReAct 循环）
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    const result = await ctx.brain.toolExecutor.execute(
      'web_search',
      JSON.stringify({ query: '今天的新闻' }),
      TOOL_CONTEXT,
    );
    expect(result.spoken).toContain('没有搜到');
    expect(result.spoken).toContain('anysearch_free');
  });
});
