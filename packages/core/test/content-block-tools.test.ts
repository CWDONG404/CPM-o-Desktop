/**
 * 后台内容块工具面单测（大段代码/文件编辑/长文 → 带编号展示卡）。
 *
 * 覆盖「后台侧规则」两半：
 * - publish_content_block：模型主动登记（严格入参、返回绑定编号、坏参数折叠为消息不打断 ReAct）；
 * - 自动兜底：白名单工具 + 超门槛才登记，非白名单/小输出一律不登记（不猜语义、不乱出卡）。
 */
import { describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { CONTENT_AUTO_BLOCK_MIN_BYTES, MEMORY_DB } from '../src/constants';
import { ContentBlockStore, inferLanguageFromPath } from '../src/services/content-blocks';
import { SqliteService } from '../src/services/sqlite';
import {
  createPublishContentBlockTool,
  maybeAutoPublishContentBlock,
  shouldAutoPublishForTool,
} from '../src/plugins/brain/content-block-tools';

function createCtx(): Context {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(ContentBlockStore);
  return ctx;
}

describe('publish_content_block（模型主动登记）', () => {
  it('登记成功返回块编号，并按类型/文件推断语言', async () => {
    const ctx = createCtx();
    const tool = createPublishContentBlockTool(ctx);
    const result = await tool.execute(
      { kind: 'code', title: '排序实现', body: 'def f(xs):\n    return sorted(xs)', file_path: 'sort.py' },
      { taskId: 'task_1' },
    );
    expect(result.contentBlockId).toBe('blk_1');
    expect(result.spoken).toContain('blk_1');
    expect(result.spoken).toContain('sort.py'.slice(0, 0) + '排序实现');
    expect(ctx.contentBlocks.get('blk_1')?.block.language).toBe('python');
  });

  it('diff 正文落库时自动解析 hunk 与增删统计', async () => {
    const ctx = createCtx();
    const tool = createPublishContentBlockTool(ctx);
    const result = await tool.execute(
      { kind: 'diff', title: '改文件', body: '--- a/x\n+++ b/x\n@@ -1 +1,2 @@\n-a\n+b\n+c', file_path: 'x.py' },
      { taskId: 'task_1' },
    );
    const block = ctx.contentBlocks.get(result.contentBlockId ?? '')?.block;
    expect(block?.kind).toBe('diff');
    if (block?.kind !== 'diff') throw new Error('应为 diff');
    expect(block.addedLines).toBe(2);
    expect(block.removedLines).toBe(1);
  });

  it('坏参数折叠为消息（不抛错、不打断 ReAct）', async () => {
    const ctx = createCtx();
    const tool = createPublishContentBlockTool(ctx);
    const result = await tool.execute({ kind: 'code', title: '', body: '' }, { taskId: 'task_1' });
    expect(result.contentBlockId).toBeUndefined();
    expect(result.spoken).toContain('[参数错误]');
  });

  it('存储缺席时返回可回填的降级文案', async () => {
    const bare = new Context(); // 不装 ContentBlockStore
    const tool = createPublishContentBlockTool(bare);
    const result = await tool.execute({ kind: 'code', title: 'x', body: 'y' }, { taskId: 'task_1' });
    expect(result.contentBlockId).toBeUndefined();
    expect(result.spoken).toContain('登记失败');
  });
});

describe('自动兜底登记（服务端补一刀）', () => {
  it('白名单工具 + 超门槛才登记', () => {
    const big = 'x'.repeat(CONTENT_AUTO_BLOCK_MIN_BYTES + 1);
    expect(shouldAutoPublishForTool('file_write', big)).toBe(true);
    expect(shouldAutoPublishForTool('file_write', 'x'.repeat(100))).toBe(false);
    // 非白名单（搜索/记忆类是给模型看的资料，不进用户界面）
    expect(shouldAutoPublishForTool('read_web', big)).toBe(false);
    expect(shouldAutoPublishForTool('web_search', big)).toBe(false);
  });

  it('登记成功时带来源文件与推断语言', () => {
    const ctx = createCtx();
    const body = 'print(1)\n'.repeat(2_000);
    const block = maybeAutoPublishContentBlock(ctx, 'file_write', body, { taskId: 'task_1' }, { filePath: 'a.py' });
    expect(block).not.toBeNull();
    expect(block?.language).toBe('python');
    expect(block?.filePath).toBe('a.py');
    expect(ctx.contentBlocks.get(block!.blockId)?.taskId).toBe('task_1');
  });

  it('小输出 / 非白名单工具一律不登记', () => {
    const ctx = createCtx();
    expect(maybeAutoPublishContentBlock(ctx, 'file_write', '小内容', { taskId: 'task_1' })).toBeNull();
    expect(
      maybeAutoPublishContentBlock(ctx, 'web_search', 'x'.repeat(CONTENT_AUTO_BLOCK_MIN_BYTES + 1), {
        taskId: 'task_1',
      }),
    ).toBeNull();
  });
});

describe('inferLanguageFromPath', () => {
  it('按扩展名推断，认不出给 plain', () => {
    expect(inferLanguageFromPath('a/b/c.ts')).toBe('typescript');
    expect(inferLanguageFromPath('x.py')).toBe('python');
    expect(inferLanguageFromPath('patch.diff')).toBe('diff');
    expect(inferLanguageFromPath('Dockerfile')).toBe('plain');
    expect(inferLanguageFromPath(undefined)).toBe('plain');
  });
});
