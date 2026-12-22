/**
 * brain-tools 配置面单测（任务模型工具的独立配置面）：
 * - 逐工具开关：disabled 的工具从 ReAct 工具列表**整个剔除**（definitions 不下发）、
 *   execute 折叠为「已停用」回填、listTools 可用性显示 disabled 态 + 直达配置引用；
 *   重开即回（热生效=按次现取）；todoEnabled 一个开关管 todo_upsert/todo_list；
 *   mcp/热注册工具不受辖（无 switchKey）；
 * - 开关映射完备性：每个 builtin 工具都有 switchKey 且是 brain-tools 合法字段；
 * - tavilyEndpoint 配置生效（web_search 打到自定义端点，空值兜底默认常量）；
 * - key 解析链优先级：brain-tools.tavilyApiKey > 旧 brain.tavilyApiKey > env TAVILY_API_KEY。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB, READ_WEB_TIMEOUT_MS, TAVILY_ENDPOINT } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as memoryPlugin from '../src/plugins/memory';
import * as brainPlugin from '../src/plugins/brain';
import {
  BRAIN_TOOLS_NAMESPACE,
  BRAIN_TOOL_SWITCHES,
  brainToolsConfigSpec,
  resolveReadWebTimeoutMs,
  resolveTavilyApiKey,
  resolveTavilyEndpoint,
} from '../src/plugins/brain/tool-config';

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
  else delete process.env.TAVILY_API_KEY;
});

async function buildCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(memoryPlugin);
  ctx.plugin(brainPlugin, {});
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const TOOL_CONTEXT = { taskId: 'task_switch_test' };

describe('brain-tools 逐工具开关', () => {
  it('关掉的工具从 ReAct 工具列表整个剔除；execute 折叠；availability 显示停用态；重开即回', async () => {
    const ctx = await buildCtx();
    const names = () => ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name);
    expect(names()).toContain('shell');

    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'shellEnabled', false);
    // definitions：整个剔除（省 token、模型不会误调）；其余工具不动
    expect(names()).not.toContain('shell');
    expect(names()).toContain('run_agent');
    // execute 兜底：in-flight 轮/外部直调折叠为「已停用」回填（不执行）
    const result = await ctx.brain.toolExecutor.execute('shell', JSON.stringify({ cmd: 'ls' }), TOOL_CONTEXT);
    expect(result.spoken).toContain('[已停用]');
    expect(result.spoken).toContain('brain-tools');
    // listTools：停用态盖过其余可用性判定，带 switchKey/enabled + 直达配置引用
    const shellInfo = ctx.brain.toolExecutor.listTools().find((info) => info.name === 'shell')!;
    expect(shellInfo.enabled).toBe(false);
    expect(shellInfo.switchKey).toBe('shellEnabled');
    expect(shellInfo.availability.status).toBe('disabled');
    expect(shellInfo.availability.detail).toContain('brain-tools');
    expect(shellInfo.availability.config).toEqual({ namespace: BRAIN_TOOLS_NAMESPACE, key: 'shellEnabled' });

    // 重开热生效（按次现取，下一轮 LLM 请求即新值）
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'shellEnabled', true);
    expect(names()).toContain('shell');
    const restored = ctx.brain.toolExecutor.listTools().find((info) => info.name === 'shell')!;
    expect(restored.enabled).toBe(true);
    expect(restored.availability.status).not.toBe('disabled');
  });

  it('todoEnabled 一个开关管 todo_upsert/todo_list；mcp/热注册工具不受辖（无 switchKey）', async () => {
    const ctx = await buildCtx();
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'todoEnabled', false);
    const names = ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name);
    expect(names).not.toContain('todo_upsert');
    expect(names).not.toContain('todo_list');
    // 热注册工具不受逐工具开关辖制：照常暴露、无 switchKey
    ctx.brain.toolExecutor.register({
      definition: { type: 'function', function: { name: 'adhoc_tool', description: '临时', parameters: { type: 'object', properties: {} } } },
      execute: async () => ({ spoken: 'ok' }),
    });
    const after = ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name);
    expect(after).toContain('adhoc_tool');
    const adhocInfo = ctx.brain.toolExecutor.listTools().find((info) => info.name === 'adhoc_tool')!;
    expect(adhocInfo.switchKey).toBeUndefined();
    expect(adhocInfo.enabled).toBeUndefined();
  });

  it('开关映射完备：每个 builtin 工具都有 switchKey 且是 brain-tools 合法字段（一一对应）', async () => {
    const ctx = await buildCtx();
    const builtin = ctx.brain.toolExecutor.listTools().filter((info) => info.source === 'builtin');
    expect(builtin.length).toBeGreaterThan(0);
    const specKeys = Object.keys(brainToolsConfigSpec.schema.shape);
    for (const info of builtin) {
      expect(info.switchKey, `${info.name} 缺 switchKey`).toBeDefined();
      expect(specKeys, `${info.name} 的 switchKey 不在 spec`).toContain(info.switchKey);
      // 默认态 = spec 默认值（绝大多数默认开；浏览器伴读的 page* 开关默认关）
      expect(info.enabled, `${info.name} 默认开关态`).toBe((brainToolsConfigSpec.defaults as Record<string, unknown>)[info.switchKey!]);
    }
    // 映射清单与实际注册的内建工具名一一对应（新增内建工具必须补开关）
    expect(new Set(builtin.map((info) => info.name))).toEqual(new Set(Object.keys(BRAIN_TOOL_SWITCHES)));
  });

  it('总开关 enabled=false：逐工具开关整体失效（工具照常暴露）', async () => {
    const ctx = await buildCtx();
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'shellEnabled', false);
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).not.toContain('shell');
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'enabled', false);
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).toContain('shell');
  });
});

describe('端点与密钥解析链', () => {
  it('tavilyEndpoint 配置生效：web_search 打到自定义端点；空值兜底默认常量', async () => {
    const ctx = await buildCtx(); // 默认降级链（resolver 现取）
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'tavilyApiKey', 'key-new');
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'tavilyEndpoint', 'https://tavily-proxy.internal/search');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ results: [{ title: 't', url: 'https://u', content: 'c' }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await ctx.brain.toolExecutor.execute('web_search', JSON.stringify({ query: 'q' }), TOOL_CONTEXT);
    expect(result.spoken).toContain('搜到 1 条');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(url).toBe('https://tavily-proxy.internal/search');
    expect(init.headers.Authorization).toBe('Bearer key-new');
    // 端点清空 → 兜底默认常量（调用路径不再硬编码常量，但默认值仍是它）
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'tavilyEndpoint', '');
    await ctx.brain.toolExecutor.execute('web_search', JSON.stringify({ query: 'q2' }), TOOL_CONTEXT);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(TAVILY_ENDPOINT);
  });

  it('Tavily key 解析链优先级：brain-tools.tavilyApiKey > 旧 brain.tavilyApiKey > env TAVILY_API_KEY', async () => {
    const ctx = await buildCtx();
    process.env.TAVILY_API_KEY = 'env-key';
    ctx.configCenter.set('brain', 'tavilyApiKey', 'old-key');
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'tavilyApiKey', 'new-key');
    expect(resolveTavilyApiKey(ctx.configCenter)).toBe('new-key');
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'tavilyApiKey', '');
    expect(resolveTavilyApiKey(ctx.configCenter)).toBe('old-key');
    ctx.configCenter.set('brain', 'tavilyApiKey', '');
    expect(resolveTavilyApiKey(ctx.configCenter)).toBe('env-key');
    delete process.env.TAVILY_API_KEY;
    expect(resolveTavilyApiKey(ctx.configCenter)).toBeUndefined();
    // endpoint / readWebTimeoutMs 解析器兜底
    expect(resolveTavilyEndpoint(ctx.configCenter)).toBe(TAVILY_ENDPOINT);
    expect(resolveReadWebTimeoutMs(ctx.configCenter)).toBe(READ_WEB_TIMEOUT_MS);
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'readWebTimeoutMs', 5_000);
    expect(resolveReadWebTimeoutMs(ctx.configCenter)).toBe(5_000);
    ctx.configCenter.set(BRAIN_TOOLS_NAMESPACE, 'readWebTimeoutMs', -1);
    expect(resolveReadWebTimeoutMs(ctx.configCenter)).toBe(READ_WEB_TIMEOUT_MS);
  });
});
