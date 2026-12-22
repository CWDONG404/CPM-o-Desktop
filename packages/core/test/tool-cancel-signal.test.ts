/**
 * 取消信号传播（打断中止线）单测：ToolContext.signal 贯穿到网络与子进程类工具。
 * - web_search：降级链的在途 fetch 收到合流信号；取消后立即中断、不降级到下一家，执行器折叠为 [已取消]；
 * - read_web：在途 fetch 被中断，不再等 readWebTimeoutMs；
 * - calculate：子进程被杀，调用立即返回；
 * - 执行器：信号已触发时不再起新的工具执行。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSearchChain } from '../src/plugins/brain/web-search';
import { createWebSearchTool } from '../src/plugins/brain/center-tools';
import { createCalculateTool } from '../src/plugins/brain/calculate-tool';
import { createReadWebTool } from '../src/plugins/brain/native-tools';
import { BrainToolExecutor, type BrainTool } from '../src/plugins/brain/tools';
import type { Context } from 'cordis';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 永不返回、只在 signal 触发时 reject 的 fetch（模拟慢网络），记录收到的信号。 */
function hangingFetch(seen: AbortSignal[], urls: string[]): typeof fetch {
  return ((url: unknown, init?: RequestInit) => {
    urls.push(String(url));
    const signal = init?.signal ?? undefined;
    if (signal) seen.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
    });
  }) as typeof fetch;
}

function executorWith(tool: BrainTool): BrainToolExecutor {
  const executor = new BrainToolExecutor();
  executor.register(tool, 'builtin');
  return executor;
}

describe('ToolContext.signal 传播', () => {
  it('web_search：取消中断在途 fetch，不降级到下一家，执行器回 [已取消]', async () => {
    const seen: AbortSignal[] = [];
    const urls: string[] = [];
    const chain = new WebSearchChain({
      provider: () => 'auto',
      tavilyApiKey: () => 'tvly-test',
      tavilyEndpoint: () => 'https://tavily.test/search',
      serperApiKey: () => undefined,
      braveApiKey: () => undefined,
      fetchImpl: hangingFetch(seen, urls),
    });
    const executor = executorWith(createWebSearchTool(chain));
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = executor.execute('web_search', JSON.stringify({ query: '北京天气', maxResults: 5 }), {
      taskId: 'task_signal',
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(urls).toEqual(['https://tavily.test/search']);
    controller.abort(new Error('任务已被用户取消'));
    const result = await pending;
    expect(result.spoken).toContain('[已取消]');
    expect(Date.now() - startedAt).toBeLessThan(2_000); // 不等单家 15s 超时
    expect(urls).toHaveLength(1); // 免 key 兜底没有被打出去
    expect(seen[0]!.aborted).toBe(true); // fetch 拿到的是合流信号
  });

  it('read_web：取消中断在途请求（不等 readWebTimeoutMs）', async () => {
    const seen: AbortSignal[] = [];
    const urls: string[] = [];
    const ctx = { configCenter: { get: (_ns: string, _key: string, fallback: unknown) => fallback } } as unknown as Context;
    const executor = executorWith(createReadWebTool(ctx, hangingFetch(seen, urls)));
    const controller = new AbortController();
    const pending = executor.execute('read_web', JSON.stringify({ url: 'https://example.test/doc' }), {
      taskId: 'task_signal',
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result = await pending;
    expect(result.spoken).toContain('[已取消] read_web');
    expect(seen[0]!.aborted).toBe(true);
  });

  it('calculate：取消即杀子进程并立即返回', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-calc-cancel-'));
    roots.push(root);
    const script = path.join(root, 'worker.py');
    fs.writeFileSync(script, 'import json, sys, time\njson.load(sys.stdin)\ntime.sleep(30)\nprint("{}")\n');
    const tool = createCalculateTool({ python: 'python3', script, timeoutMs: 20_000 });
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = tool.execute({ expression: '1+1' }, { taskId: 'task_signal', signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 200));
    controller.abort();
    const result = JSON.parse((await pending).spoken) as { ok: boolean };
    expect(result.ok).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('执行器：信号已触发时不再执行工具', async () => {
    let executed = 0;
    const executor = executorWith({
      definition: { type: 'function', function: { name: 'side_effect', parameters: { type: 'object', properties: {} } } },
      execute: async () => {
        executed += 1;
        return { spoken: '写了一条数据' };
      },
    });
    const controller = new AbortController();
    controller.abort();
    const result = await executor.execute('side_effect', '{}', { taskId: 'task_signal', signal: controller.signal });
    expect(result.spoken).toContain('[已取消]');
    expect(executed).toBe(0);
  });
});
