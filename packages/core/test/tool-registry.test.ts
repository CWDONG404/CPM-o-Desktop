/**
 * tool-registry 热注册闭环单测：manifest zod 校验、状态机 pending→approved→active
 * （autoApprove 直通 / 大脑缺席停留 approved）、fs.watch 去抖热注册、
 * shell 类经 Executor local 驱动、echo-demo（node 类，参数 JSON stdin）端到端。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Context } from 'cordis';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import { ExecutorService } from '../src/services/executor';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import {
  dynamicToolManifestSchema,
  toolRegistryConfigSpec,
  type DynamicToolManifest,
  type FrontendToolProjectionEvent,
} from '../src/plugins/tool-registry';

const REPO_DYNAMIC_DIR = path.resolve(__dirname, '../../../tools/dynamic');

const contexts: Context[] = [];
const tmpRoots: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-tools-'));
  tmpRoots.push(dir);
  return dir;
}

function writeTool(root: string, dirName: string, manifest: Record<string, unknown>, entryContent = ''): void {
  const dir = path.join(root, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const entry = typeof manifest.entry === 'string' ? manifest.entry : 'entry.mjs';
  fs.writeFileSync(path.join(dir, entry), entryContent);
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

interface CreateOptions {
  brain?: boolean;
  executor?: boolean;
  watch?: boolean;
  /** 落盘库路径（审核持久化重启恢复测试用；缺省内存库）。 */
  dbPath?: string;
}

async function createCtx(dynamicDir: string, options: CreateOptions = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  if (options.executor === true) ctx.plugin(ExecutorService, { workspacesRoot: makeTmpDir() });
  if (options.brain !== false) ctx.plugin(brainPlugin, { tavily: null });
  ctx.plugin(toolRegistryPlugin, { dynamicDir, watch: options.watch === true });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const validManifest = (name: string): DynamicToolManifest => ({
  name,
  description: `${name} 测试工具`,
  paramsSchema: { type: 'object', properties: {} },
  kind: 'node',
  entry: 'entry.mjs',
  risk: 'low',
});

describe('manifest 校验', () => {
  it('zod schema：合法通过，坏工具名/缺字段/entry 越界拒绝', () => {
    expect(dynamicToolManifestSchema.safeParse(validManifest('good_tool')).success).toBe(true);
    expect(dynamicToolManifestSchema.safeParse({ ...validManifest('t'), name: 'Bad-Name' }).success).toBe(false);
    expect(dynamicToolManifestSchema.safeParse({ ...validManifest('t'), kind: 'python' }).success).toBe(false);
    const { kind: _kind, ...missing } = validManifest('t');
    expect(dynamicToolManifestSchema.safeParse(missing).success).toBe(false);
    expect(dynamicToolManifestSchema.safeParse({ ...validManifest('t'), entry: '../escape.mjs' }).success).toBe(false);
    expect(dynamicToolManifestSchema.safeParse({ ...validManifest('t'), entry: '/abs/entry.mjs' }).success).toBe(false);
    expect(dynamicToolManifestSchema.safeParse({ ...validManifest('t'), risk: 'extreme' }).success).toBe(false);
  });

  it('scan：非法 manifest 记入 invalid 清单，不进注册表；修好后重扫移出', async () => {
    const root = makeTmpDir();
    writeTool(root, 'broken', { name: 'broken', description: 'x' }); // 缺 kind/entry/...
    writeTool(root, 'fine', validManifest('fine_tool'));
    const ctx = await createCtx(root);
    expect(ctx.toolRegistry.list().map((t) => t.manifest.name)).toEqual(['fine_tool']);
    expect(ctx.toolRegistry.listInvalid()).toHaveLength(1);
    expect(ctx.toolRegistry.listInvalid()[0]?.error).toContain('manifest 校验失败');

    writeTool(root, 'broken', validManifest('broken_tool'));
    ctx.toolRegistry.scan();
    expect(ctx.toolRegistry.listInvalid()).toHaveLength(0);
    expect(ctx.toolRegistry.get('broken_tool')?.status).toBe('pending');
  });

  it('entry 文件不存在 → invalid', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'ghost');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(validManifest('ghost_tool')));
    const ctx = await createCtx(root);
    expect(ctx.toolRegistry.listInvalid()[0]?.error).toContain('entry 不存在');
  });
});

describe('状态机 pending → approved → active', () => {
  it('默认 autoApprove=false：扫描进 pending，approve 后（大脑在场）直达 active', async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('demo_tool'), 'process.stdout.write("ok")');
    const ctx = await createCtx(root);
    expect(ctx.toolRegistry.get('demo_tool')?.status).toBe('pending');
    // pending 工具不在大脑工具面
    expect(ctx.brain.toolExecutor.definitions().map((d) => d.function.name)).not.toContain('demo_tool');

    expect(ctx.toolRegistry.approve('demo_tool')).toBe(true);
    expect(ctx.toolRegistry.approve('demo_tool')).toBe(false); // 非 pending 不可重复审批
    expect(ctx.toolRegistry.get('demo_tool')?.status).toBe('active');
    expect(ctx.brain.toolExecutor.definitions().map((d) => d.function.name)).toContain('demo_tool');
  });

  it('大脑缺席：approve 后停留 approved（不 throw）', async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('lonely_tool'));
    const ctx = await createCtx(root, { brain: false });
    expect(ctx.toolRegistry.approve('lonely_tool')).toBe(true);
    expect(ctx.toolRegistry.get('lonely_tool')?.status).toBe('approved');
  });

  it("配置中心 'tool-registry'.autoApprove=true：重扫直通 active", async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('auto_tool'));
    const ctx = await createCtx(root);
    expect(ctx.toolRegistry.get('auto_tool')?.status).toBe('pending');
    ctx.configCenter.set(toolRegistryConfigSpec.namespace, 'autoApprove', true);
    ctx.toolRegistry.scan();
    expect(ctx.toolRegistry.get('auto_tool')?.status).toBe('active');
    // 新工具落盘 → 扫描即直通
    writeTool(root, 'demo2', validManifest('auto_tool2'));
    ctx.toolRegistry.scan();
    expect(ctx.toolRegistry.get('auto_tool2')?.status).toBe('active');
  });

  it('disable：active → disabled，大脑工具面同名覆盖为停用桩', async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('off_tool'));
    const ctx = await createCtx(root);
    ctx.toolRegistry.approve('off_tool');
    expect(ctx.toolRegistry.disable('off_tool')).toBe(true);
    expect(ctx.toolRegistry.get('off_tool')?.status).toBe('disabled');
    const result = await ctx.brain.toolExecutor.execute('off_tool', '{}', { taskId: 't1' });
    expect(result.spoken).toContain('[工具已停用]');
  });

  it('description 覆盖走配置中心（只改文案，schema 原样）', async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('doc_tool'));
    const ctx = await createCtx(root);
    ctx.toolRegistry.approve('doc_tool');
    ctx.configCenter.set('tools', 'descriptionOverrides', { doc_tool: '新文案' });
    const definition = ctx.brain.toolExecutor.definitions().find((d) => d.function.name === 'doc_tool');
    expect(definition?.function.description).toBe('新文案');
    expect(ctx.toolRegistry.get('doc_tool')?.manifest.description).toBe('新文案');
  });

  it('动态工具审核后默认不进前台，显式开启 frontend 后可投影且执行仍受三层开关约束', async () => {
    const root = makeTmpDir();
    writeTool(root, 'demo', validManifest('front_tool'), 'process.stdout.write("front-ok")');
    const ctx = await createCtx(root);
    ctx.toolRegistry.approve('front_tool');
    expect(ctx.toolRegistry.frontendDefinitions()).toEqual([]);

    ctx.toolRegistry.setSwitches('front_tool', { frontend: true, background: true, skill: true });
    expect(ctx.toolRegistry.frontendDefinitions().map((definition) => definition.function.name)).toEqual(['front_tool']);
    const result = await ctx.toolRegistry.execute('front_tool', {}, { taskId: 't-front', surface: 'frontend' });
    expect(result.spoken).toContain('front-ok');

    ctx.toolRegistry.setSwitches('front_tool', { frontend: false, background: true, skill: true });
    const blocked = await ctx.toolRegistry.execute('front_tool', {}, { taskId: 't-front', surface: 'frontend' });
    expect(blocked.spoken).toContain('[已停用]');
  });

  it('前台投影开关实时发 upsert/remove，重复写同值不重复通知', async () => {
    const root = makeTmpDir();
    writeTool(root, 'live', validManifest('live_tool'), 'process.stdout.write("live-ok")');
    const ctx = await createCtx(root);
    ctx.toolRegistry.approve('live_tool');
    const events: FrontendToolProjectionEvent[] = [];
    const unsubscribe = ctx.toolRegistry.onFrontendProjection((event) => events.push(event));

    ctx.toolRegistry.setSwitches('live_tool', { frontend: true, background: true, skill: true });
    ctx.toolRegistry.setSwitches('live_tool', { frontend: true, background: true, skill: true });
    ctx.toolRegistry.setSwitches('live_tool', { frontend: false, background: true, skill: true });
    unsubscribe();

    expect(events.map((event) => event.action)).toEqual(['upsert', 'remove']);
    expect(events[0]?.definition).toMatchObject({
      type: 'function',
      function: { name: 'live_tool', description: 'live_tool 测试工具' },
    });
  });

  it('front_dynamic_tool 只发布已审核 active 工具，并可从前台收回', async () => {
    const root = makeTmpDir();
    writeTool(root, 'front', validManifest('front_publish_tool'), 'process.stdout.write("front-publish-ok")');
    const ctx = await createCtx(root);

    const pending = await ctx.brain.toolExecutor.execute(
      'front_dynamic_tool',
      JSON.stringify({ action: 'publish', name: 'front_publish_tool' }),
      { taskId: 't-publish' },
    );
    expect(pending.spoken).toContain('[待审核]');
    expect(ctx.toolRegistry.getSwitches('front_publish_tool').frontend).toBe(false);

    expect(ctx.toolRegistry.approve('front_publish_tool')).toBe(true);
    const published = await ctx.brain.toolExecutor.execute(
      'front_dynamic_tool',
      JSON.stringify({ action: 'publish', name: 'front_publish_tool' }),
      { taskId: 't-publish' },
    );
    expect(published.spoken).toContain('已将 front_publish_tool 发布到前台工具面');
    expect(ctx.toolRegistry.frontendDefinitions().map((definition) => definition.function.name)).toContain(
      'front_publish_tool',
    );
    expect(ctx.toolRegistry.getSwitches('front_publish_tool')).toMatchObject({
      frontend: true,
      background: true,
      skill: true,
    });

    const listed = await ctx.brain.toolExecutor.execute(
      'front_dynamic_tool',
      JSON.stringify({ action: 'list' }),
      { taskId: 't-publish' },
    );
    expect(listed.spoken).toContain('front_publish_tool: status=active, frontend=on');

    const unpublished = await ctx.brain.toolExecutor.execute(
      'front_dynamic_tool',
      JSON.stringify({ action: 'unpublish', name: 'front_publish_tool' }),
      { taskId: 't-publish' },
    );
    expect(unpublished.spoken).toContain('已关闭 front_publish_tool 的前台投影');
    expect(ctx.toolRegistry.frontendDefinitions()).toEqual([]);
  });
});

describe('审核状态持久化（dynamic_tool_reviews，重启恢复）', () => {
  /** 模拟重启：从收尾清单摘除后立即 stop（afterEach 不再重复 stop）。 */
  const shutdown = async (ctx: Context): Promise<void> => {
    contexts.splice(contexts.indexOf(ctx), 1);
    await ctx.stop();
  };

  it('approve 后重启（同库新 ctx）：恢复 active，不回 pending', async () => {
    const root = makeTmpDir();
    const dbPath = path.join(makeTmpDir(), 'reviews.db');
    writeTool(root, 'keep', validManifest('keep_tool'));
    const first = await createCtx(root, { dbPath });
    expect(first.toolRegistry.approve('keep_tool')).toBe(true);
    expect(first.toolRegistry.get('keep_tool')?.status).toBe('active');
    await shutdown(first);

    const second = await createCtx(root, { dbPath });
    expect(second.toolRegistry.get('keep_tool')?.status).toBe('active');
    expect(second.brain.toolExecutor.definitions().map((d) => d.function.name)).toContain('keep_tool');
  });

  it('reject 后重启：保持 disabled，不进大脑工具面', async () => {
    const root = makeTmpDir();
    const dbPath = path.join(makeTmpDir(), 'reviews.db');
    writeTool(root, 'no', validManifest('no_tool'));
    const first = await createCtx(root, { dbPath });
    expect(first.toolRegistry.reject('no_tool')).toBe(true);
    await shutdown(first);

    const second = await createCtx(root, { dbPath });
    expect(second.toolRegistry.get('no_tool')?.status).toBe('disabled');
    expect(second.brain.toolExecutor.definitions().map((d) => d.function.name)).not.toContain('no_tool');
  });

  it('manifest 变更后重启：哈希不匹配 → 回 pending 须重审', async () => {
    const root = makeTmpDir();
    const dbPath = path.join(makeTmpDir(), 'reviews.db');
    writeTool(root, 'mut', validManifest('mut_tool'));
    const first = await createCtx(root, { dbPath });
    first.toolRegistry.approve('mut_tool');
    await shutdown(first);

    // 改 description（manifest 内容变更 = 审核对象变更）
    writeTool(root, 'mut', { ...validManifest('mut_tool'), description: '改过说明的新版本' });
    const second = await createCtx(root, { dbPath });
    expect(second.toolRegistry.get('mut_tool')?.status).toBe('pending');
  });
});

describe('fs.watch 热注册（去抖 500ms）', () => {
  it('新工具目录落盘 → 去抖重扫自动入表', async () => {
    const root = makeTmpDir();
    const ctx = await createCtx(root, { watch: true });
    expect(ctx.toolRegistry.list()).toHaveLength(0);
    writeTool(root, 'hot', validManifest('hot_tool'));
    await vi.waitFor(() => expect(ctx.toolRegistry.get('hot_tool')?.status).toBe('pending'), {
      timeout: 5000,
      interval: 100,
    });
  });
});

describe('动态工具执行', () => {
  it('node 工具不读取 stdin 并立即退出时不因 EPIPE 泄漏未处理异常', async () => {
    const root = makeTmpDir();
    writeTool(root, 'fast', validManifest('fast_tool'), 'process.stdout.write("fast-ok"); process.exit(0)');
    const ctx = await createCtx(root);
    ctx.toolRegistry.approve('fast_tool');
    const result = await ctx.brain.toolExecutor.execute('fast_tool', JSON.stringify({ ignored: true }), {
      taskId: 't-fast',
    });
    expect(result.spoken).toContain('fast-ok');
  });

  it('shell 类经 Executor local 驱动执行（参数 JSON 作 argv）', async () => {
    const root = makeTmpDir();
    const dir = path.join(root, 'shelly');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.sh'), '#!/bin/sh\necho "shell-ok $1"\n');
    fs.chmodSync(path.join(dir, 'run.sh'), 0o755);
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ ...validManifest('shell_tool'), kind: 'shell', entry: 'run.sh' }),
    );
    const ctx = await createCtx(root, { executor: true });
    ctx.toolRegistry.approve('shell_tool');
    const result = await ctx.brain.toolExecutor.execute('shell_tool', JSON.stringify({ flag: 1 }), { taskId: 't-shell' });
    expect(result.spoken).toContain('shell-ok');
    expect(result.spoken).toContain('"flag":1');
    // 全程审计落 executor_runs
    const runs = ctx.executor.listRuns('t-shell');
    expect(runs).toHaveLength(1);
    expect(runs[0]?.cmd).toContain('run.sh');
  });

  it('echo-demo 端到端：仓库 tools/dynamic 示例，node 类参数 JSON stdin 回显', async () => {
    const ctx = await createCtx(REPO_DYNAMIC_DIR);
    expect(ctx.toolRegistry.get('echo_demo')?.status).toBe('pending');
    ctx.toolRegistry.approve('echo_demo');
    expect(ctx.toolRegistry.get('echo_demo')?.status).toBe('active');
    const result = await ctx.brain.toolExecutor.execute('echo_demo', JSON.stringify({ message: '你好，动态工具' }), {
      taskId: 't-echo',
    });
    expect(JSON.parse(result.spoken)).toEqual({ echo: { message: '你好，动态工具' } });
  });
});
