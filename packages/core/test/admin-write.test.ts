/**
 * 管理面写网关单测（tech-doc 缺口"管理面写接口缺失"）：
 * 规则 / 工具三层开关与热注册审核 / cron / todo / toolflow 五组写 API 的
 * happy path + zod 拒绝（AdminValidationError 折叠，admin-server 路由据此回 400）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { AdminValidationError, type Rule } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as ruleGatePlugin from '../src/plugins/rule-gate';
import * as cronPlugin from '../src/plugins/cron';
import * as todoPlugin from '../src/plugins/todo';
import * as toolflowPlugin from '../src/plugins/toolflow';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import { createRuleGateway } from '../src/plugins/rule-gate';
import { createCronGateway } from '../src/plugins/cron';
import { createTodoGateway } from '../src/plugins/todo';
import { createToolflowGateway } from '../src/plugins/toolflow';
import { createToolAdminGateway } from '../src/plugins/tool-registry';

const contexts: Context[] = [];
const tmpPaths: string[] = [];

interface CreateOptions {
  /** 动态工具目录（tool-registry 用；缺省不装 tool-registry）。 */
  dynamicDir?: string;
  /** SQLite 库文件（缺省内存库；toolflow 持久化用临时文件重启验证）。 */
  dbPath?: string;
}

async function createCtx(options: CreateOptions = {}): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: options.dbPath ?? MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(ruleGatePlugin);
  ctx.plugin(cronPlugin, { autoStart: false });
  ctx.plugin(todoPlugin);
  ctx.plugin(toolflowPlugin);
  if (options.dynamicDir !== undefined) {
    ctx.plugin(toolRegistryPlugin, { dynamicDir: options.dynamicDir, watch: false });
  }
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

/** 动态工具 fixture：<tmp>/echo_tool/manifest.json + entry。 */
function makeDynamicToolDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpm-admin-write-tools-'));
  tmpPaths.push(dir);
  const toolDir = path.join(dir, 'echo_tool');
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, 'run.mjs'), 'process.stdout.write("ok");\n');
  fs.writeFileSync(
    path.join(toolDir, 'manifest.json'),
    JSON.stringify({
      name: 'echo_tool',
      description: '回显测试工具',
      paramsSchema: { type: 'object', properties: {} },
      kind: 'node',
      entry: 'run.mjs',
      risk: 'low',
    }),
  );
  return dir;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const p of tmpPaths.splice(0)) fs.rmSync(p, { recursive: true, force: true });
});

const validRuleBody = {
  source: 'user',
  trigger: { kind: 'keyword', params: { keyword: '你好' } },
  action: { kind: 'speak', payload: { text: '在呢' } },
  priority: 2,
  cooldown_ms: 1000,
  enabled: false,
};

describe('规则写网关（POST/PUT/DELETE /rules + enable）', () => {
  it('happy path：建规则（id 服务端生成）→ pending → enable → 出现在启用集', async () => {
    const ctx = await createCtx();
    const gateway = createRuleGateway(ctx.ruleGate);
    const created = gateway.create(validRuleBody);
    expect(created.id).toMatch(/^rule_/);
    expect(gateway.listPending().map((rule: Rule) => rule.id)).toContain(created.id);

    expect(gateway.enable(created.id)).toBe(true);
    expect(gateway.list().find((rule) => rule.id === created.id)?.enabled).toBe(true);

    const updated = gateway.update(created.id, { ...validRuleBody, priority: 5, enabled: true });
    expect(updated?.priority).toBe(5);

    expect(gateway.remove(created.id)).toBe(true);
    expect(gateway.remove(created.id)).toBe(false);
    expect(gateway.update('rule_nope', validRuleBody)).toBeUndefined();
  });

  it('zod 拒绝：非法 source / 缺 action → AdminValidationError；重复 id 拒绝', async () => {
    const ctx = await createCtx();
    const gateway = createRuleGateway(ctx.ruleGate);
    expect(() => gateway.create({ ...validRuleBody, source: 'nobody' })).toThrow(AdminValidationError);
    expect(() => gateway.create({ source: 'user' })).toThrow(/rule 校验失败/);

    const created = gateway.create({ ...validRuleBody, id: 'rule_dup' });
    expect(created.id).toBe('rule_dup');
    expect(() => gateway.create({ ...validRuleBody, id: 'rule_dup' })).toThrow(/已存在/);
  });
});

describe('工具三层开关 + 热注册审核网关', () => {
  it('happy path：缺省三层全开；PUT 落配置中心 tools namespace 并写 config_history', async () => {
    const ctx = await createCtx({ dynamicDir: makeDynamicToolDir() });
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.getSwitches('shell')).toEqual({ name: 'shell', frontend: true, background: true, skill: true });

    const written = gateway.setSwitches('shell', { frontend: false, background: true, skill: false });
    expect(written).toEqual({ name: 'shell', frontend: false, background: true, skill: false });
    expect(gateway.getSwitches('shell').frontend).toBe(false);
    // 写操作留痕：config_history 有 tools.switchOverrides 行
    const history = ctx.configCenter.history('tools');
    expect(history.some((entry) => entry.key === 'switchOverrides')).toBe(true);
  });

  it('zod 拒绝：三布尔缺一/类型不对 → AdminValidationError', async () => {
    const ctx = await createCtx({ dynamicDir: makeDynamicToolDir() });
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(() => gateway.setSwitches('shell', { frontend: true, background: true })).toThrow(AdminValidationError);
    expect(() => gateway.setSwitches('shell', { frontend: 'yes', background: true, skill: true })).toThrow(
      /工具开关校验失败/,
    );
  });

  it('工具提示词 override 可写、可清除并留配置历史', async () => {
    const ctx = await createCtx({ dynamicDir: makeDynamicToolDir() });
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.getDescription('echo_tool')).toEqual({ name: 'echo_tool', descriptionOverride: '' });
    expect(gateway.setDescription('echo_tool', { description: '只回显经过校验的输入。' })).toEqual({
      name: 'echo_tool',
      descriptionOverride: '只回显经过校验的输入。',
    });
    expect(ctx.toolRegistry.get('echo_tool')?.manifest.description).toBe('只回显经过校验的输入。');
    expect(gateway.setDescription('echo_tool', { description: '' }).descriptionOverride).toBe('');
    expect(ctx.configCenter.history('tools').some((entry) => entry.key === 'descriptionOverrides')).toBe(true);
  });

  it('审核状态机：pending → approve；非 pending 拒绝 invalid_state；未知 not_found', async () => {
    const ctx = await createCtx({ dynamicDir: makeDynamicToolDir() });
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    const listed = gateway.listDynamic();
    expect(listed.map((tool) => tool.name)).toContain('echo_tool');
    expect(listed.find((tool) => tool.name === 'echo_tool')?.status).toBe('pending');

    expect(gateway.approveDynamic('echo_tool')).toBe('ok');
    expect(gateway.approveDynamic('echo_tool')).toBe('invalid_state'); // 已 approved 不能再 approve
    expect(gateway.rejectDynamic('echo_tool')).toBe('invalid_state'); // 非 pending 不能 reject
    expect(gateway.approveDynamic('ghost_tool')).toBe('not_found');
  });

  it('reject：pending → disabled', async () => {
    const ctx = await createCtx({ dynamicDir: makeDynamicToolDir() });
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.rejectDynamic('echo_tool')).toBe('ok');
    expect(gateway.listDynamic().find((tool) => tool.name === 'echo_tool')?.status).toBe('disabled');
  });
});

describe('cron 写网关（POST/PUT/DELETE /cron + pause/resume）', () => {
  it('happy path：建 → 改（last_run_at 归零）→ 停/启 → 删', async () => {
    const ctx = await createCtx();
    const gateway = createCronGateway(ctx.cron);
    const job = gateway.create({ expr: '*/5 * * * *', prompt: '每 5 分钟巡检' });
    expect(job.expr).toBe('*/5 * * * *');
    expect(gateway.list().map((item) => item.id)).toContain(job.id);

    const updated = gateway.update(job.id, { intervalMs: 60_000, prompt: '改为每分钟' });
    expect(updated?.intervalMs).toBe(60_000);
    expect(updated?.expr).toBeNull();
    expect(updated?.lastRunAt).toBeNull();

    expect(gateway.pause(job.id)).toBe(true);
    expect(gateway.get(job.id)?.enabled).toBe(false);
    expect(gateway.resume(job.id)).toBe(true);
    expect(gateway.remove(job.id)).toBe(true);
    expect(gateway.remove(job.id)).toBe(false);
    expect(gateway.update('cron_nope', { expr: '* * * * *', prompt: 'x' })).toBeUndefined();
  });

  it('zod 拒绝：三选一违约 / 非法表达式 → AdminValidationError', async () => {
    const ctx = await createCtx();
    const gateway = createCronGateway(ctx.cron);
    expect(() => gateway.create({ prompt: '啥都没给' })).toThrow(AdminValidationError);
    expect(() => gateway.create({ expr: '*/5 * * * *', onceAt: Date.now() + 1000, prompt: '给了俩' })).toThrow(
      /三选一/,
    );
    expect(() => gateway.create({ expr: '不是表达式', prompt: '坏表达式' })).toThrow(/非法 cron 表达式/);
  });
});

describe('todo 写网关（POST/PUT/DELETE /todos）', () => {
  it('happy path：建 → 局部更新 → 状态过滤 → 删', async () => {
    const ctx = await createCtx();
    const gateway = createTodoGateway(ctx.todo);
    const item = gateway.create({ title: '写周报', detail: '本周进展' });
    expect(item.status).toBe('open');

    const updated = gateway.update(item.id, { status: 'doing' });
    expect(updated?.status).toBe('doing');
    expect(updated?.title).toBe('写周报');

    expect(gateway.list('doing').map((todo) => todo.id)).toContain(item.id);
    expect(gateway.list('done')).toHaveLength(0);
    expect(gateway.remove(item.id)).toBe(true);
    expect(gateway.update(item.id, { status: 'done' })).toBeUndefined();
  });

  it('zod 拒绝：空 title / 空 patch / 非法 status → AdminValidationError', async () => {
    const ctx = await createCtx();
    const gateway = createTodoGateway(ctx.todo);
    expect(() => gateway.create({ title: '' })).toThrow(AdminValidationError);
    expect(() => gateway.create({})).toThrow(/todo 校验失败/);
    const item = gateway.create({ title: '合法任务' });
    expect(() => gateway.update(item.id, {})).toThrow(/至少提供一项/);
    expect(() => gateway.update(item.id, { status: 'archived' })).toThrow(AdminValidationError);
    expect(() => gateway.list('archived')).toThrow(/status 非法/);
  });
});

describe('toolflow 写网关（流定义落 toolflow_flows 表）', () => {
  const validFlow = {
    id: 'flow_demo',
    name: '演示流',
    entry: 'step1',
    nodes: [
      { id: 'step1', kind: 'tool', tool: 'emit', args: { value: 'a' }, next: ['step2'] },
      { id: 'step2', kind: 'parallel', next: [] },
    ],
  };

  it('happy path：建 → 查 → 改 → 删；重启后从表装载（不再内存态）', async () => {
    const dbPath = path.join(os.tmpdir(), `cpm-admin-write-flow-${Date.now()}-${process.pid}.db`);
    tmpPaths.push(dbPath);
    const ctx1 = await createCtx({ dbPath });
    const gateway1 = createToolflowGateway(ctx1.toolflow);
    const created = gateway1.create(validFlow);
    expect(created.id).toBe('flow_demo');
    expect(created.nodes).toHaveLength(2);
    expect(gateway1.list().map((flow) => flow.id)).toContain('flow_demo');

    const updated = gateway1.update('flow_demo', { ...validFlow, name: '改名后的流' });
    expect(updated?.name).toBe('改名后的流');
    // 重复 id 建流拒绝（更新走 PUT）
    expect(() => gateway1.create(validFlow)).toThrow(/已存在/);
    await ctx1.stop();
    contexts.splice(contexts.indexOf(ctx1), 1);

    // 重启：流定义从 toolflow_flows 表装载回内存注册表
    const ctx2 = await createCtx({ dbPath });
    const gateway2 = createToolflowGateway(ctx2.toolflow);
    expect(gateway2.get('flow_demo')?.name).toBe('改名后的流');
    expect(ctx2.toolflow.get('flow_demo')?.entry).toBe('step1');

    expect(gateway2.remove('flow_demo')).toBe(true);
    expect(gateway2.remove('flow_demo')).toBe(false);
    expect(gateway2.update('flow_demo', validFlow)).toBeUndefined();
  });

  it('zod/结构拒绝：空 nodes、入口缺失、有环 → AdminValidationError', async () => {
    const ctx = await createCtx();
    const gateway = createToolflowGateway(ctx.toolflow);
    expect(() => gateway.create({ id: 'flow_bad', name: '坏流', entry: 'x', nodes: [] })).toThrow(
      AdminValidationError,
    );
    expect(() =>
      gateway.create({
        id: 'flow_bad',
        name: '坏流',
        entry: 'ghost',
        nodes: [{ id: 'step1', kind: 'parallel', next: [] }],
      }),
    ).toThrow(/入口节点不存在/);
    expect(() =>
      gateway.create({
        id: 'flow_cycle',
        name: '环流',
        entry: 'a',
        nodes: [
          { id: 'a', kind: 'parallel', next: ['b'] },
          { id: 'b', kind: 'parallel', next: ['a'] },
        ],
      }),
    ).toThrow(/存在环/);
  });
});
