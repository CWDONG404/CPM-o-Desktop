/**
 * 自动兜底登记的真链路测试（brain ReAct 工具结果 → 服务端补登记 → 结论回填带块号）。
 *
 * 与 content-block-tools.test.ts 的区别：那边钉单函数行为，这边钉**接进 ReAct 循环后
 * 真的会发生**——包括"结论被 2048B 截断时不能拿它登记、要回读文件原文"这条关键纪律。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { ContentBlockStore } from '../src/services/content-blocks';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import type { LlmClient } from '../src/plugins/brain';

const contexts: Context[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** 首轮调 file_write 写一个大文件，次轮给结论——检验自动兜底回读的是文件原文。 */
function writingLlm(target: string): { llm: LlmClient; seen: string[] } {
  const seen: string[] = [];
  let round = 0;
  // 超过 CONTENT_AUTO_BLOCK_MIN_BYTES（8KB）才会触发兜底——这里给足量
  const big = `${Array.from({ length: 1_200 }, (_, i) => `line_${i} = ${i}  # 填充到超门槛`).join('\n')}\n`;
  const llm: LlmClient = {
    chat: async (messages) => {
      round += 1;
      if (round === 1) {
        return {
          content: '',
          toolCalls: [{ id: 'call_write', name: 'file_write', arguments: JSON.stringify({ path: target, content: big }) }],
        };
      }
      seen.push(JSON.stringify(messages.at(-1)));
      return { content: '文件写好了。', toolCalls: [] };
    },
  };
  return { llm, seen };
}

async function createCtx(llm: LlmClient): Promise<Context> {
  const ctx = new Context();
  const workspacesRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-cb-'));
  roots.push(workspacesRoot);
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  ctx.plugin(AgentBusService);
  ctx.plugin(ExecutorService, { workspacesRoot });
  ctx.plugin(configCenterPlugin);
  await ctx.start();
  ctx.plugin(brainPlugin, { llm });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

describe('自动兜底登记（真链路）', () => {
  it('file_write 大文件 → 服务端自动登记，块带文件路径与语言，正文是文件原文', async () => {
    const { llm } = writingLlm('big.py');
    const ctx = await createCtx(llm);
    const taskId = ctx.brain.delegate('写个大文件').id;
    await ctx.brain.waitForTask(taskId, 5_000);

    const blocks = ctx.contentBlocks.listByTask(taskId);
    expect(blocks).toHaveLength(1);
    const block = blocks[0]!;
    expect(block.block.kind).toBe('code');
    expect(block.block.filePath).toBe('big.py');
    expect(block.block.language).toBe('python');
    // 正文是文件原文（400 行），不是被截断的结论/摘要
    expect(block.block.lineCount).toBeGreaterThan(1_000);
    expect(block.block.body).toContain('line_1199 = 1199');
    // 归属会话/任务落库正确
    expect(block.taskId).toBe(taskId);
  });

  it('小文件不登记（不够展示价值，不占用户界面）', async () => {
    let round = 0;
    const llm: LlmClient = {
      chat: async () => {
        round += 1;
        if (round === 1) {
          return {
            content: '',
            toolCalls: [{ id: 'call_small', name: 'file_write', arguments: JSON.stringify({ path: 'tiny.py', content: 'print(1)\n' }) }],
          };
        }
        return { content: '写好了。', toolCalls: [] };
      },
    };
    const ctx = await createCtx(llm);
    const taskId = ctx.brain.delegate('写个小文件').id;
    await ctx.brain.waitForTask(taskId, 5_000);
    expect(ctx.contentBlocks.listByTask(taskId)).toHaveLength(0);
  });

  it('登记后网关能按任务取回（管理面反查通路）', async () => {
    const { llm } = writingLlm('again.py');
    const ctx = await createCtx(llm);
    const taskId = ctx.brain.delegate('再写一个').id;
    await ctx.brain.waitForTask(taskId, 5_000);
    expect(ctx.contentBlocks.listByTask(taskId)).toHaveLength(1);
  });
});
