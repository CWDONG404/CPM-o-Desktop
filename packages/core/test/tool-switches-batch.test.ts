/**
 * 三层开关批量读写（能力页 GET / PUT /tools/switches 的 core 侧）：
 * - listSwitches：语义同逐个 getSwitches（热注册工具前台层缺省关，其余三层全开；override 优先；按入参顺序）；
 * - setSwitchesBatch：整组并进 override 只写一次（一条 config_history），不动别的工具的 override，同名以后者为准；
 *   后台层关掉即从 ReAct 工具列表剔除；active 动态工具前台层变化照单个写入口径推投影；
 * - 网关校验：非数组 / 缺字段 / 空名 / 超上限 → AdminValidationError；空数组不写库；
 * - tools.switchOverrides 由配置文件提供时拒写（ConfigValidationError）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from 'cordis';
import { AdminValidationError, ConfigValidationError } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as brainPlugin from '../src/plugins/brain';
import * as toolRegistryPlugin from '../src/plugins/tool-registry';
import { TOOL_SWITCHES_BATCH_MAX, createToolAdminGateway, type FrontendToolProjectionEvent } from '../src/plugins/tool-registry';

const contexts: Context[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** 一个 node 型动态工具（front_tool），可选配置文件层。 */
async function createCtx(configFile?: string): Promise<Context> {
  const dynamicDir = tmpDir('cpm-batch-tools-');
  const toolDir = path.join(dynamicDir, 'front');
  fs.mkdirSync(toolDir, { recursive: true });
  fs.writeFileSync(path.join(toolDir, 'entry.mjs'), 'process.stdout.write("ok")');
  fs.writeFileSync(
    path.join(toolDir, 'manifest.json'),
    JSON.stringify({ name: 'front_tool', description: '前台测试工具', paramsSchema: { type: 'object', properties: {} }, kind: 'node', entry: 'entry.mjs', risk: 'low' }),
  );
  const ctx = new Context();
  if (configFile !== undefined) ctx.configFile = configFile;
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(brainPlugin, { tavily: null });
  ctx.plugin(toolRegistryPlugin, { dynamicDir, watch: false });
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

const historyRows = (ctx: Context) => ctx.configCenter.history('tools').filter((entry) => entry.key === 'switchOverrides').length;

describe('三层开关批量', () => {
  it('listSwitches：同逐个 getSwitches（热注册工具前台层缺省关），按入参顺序', async () => {
    const ctx = await createCtx();
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    ctx.toolRegistry.setSwitches('shell', { frontend: false, background: false, skill: true });
    expect(gateway.listSwitches!(['shell', 'front_tool', 'mcp_x_y'])).toEqual([
      { name: 'shell', frontend: false, background: false, skill: true },
      { name: 'front_tool', frontend: false, background: true, skill: true },
      { name: 'mcp_x_y', frontend: true, background: true, skill: true },
    ]);
    expect(gateway.listSwitches!([])).toEqual([]);
  });

  it('setSwitchesBatch：一次写入一条 history、不动别的 override、同名后者为准、后台层关即剔除、前台投影照推', async () => {
    const ctx = await createCtx();
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(ctx.toolRegistry.approve('front_tool')).toBe(true);
    ctx.toolRegistry.setSwitches('calculate', { frontend: false, background: true, skill: true });
    const events: FrontendToolProjectionEvent[] = [];
    ctx.toolRegistry.onFrontendProjection((event) => events.push(event));
    const before = historyRows(ctx);
    const written = gateway.setSwitchesBatch!([
      { name: 'read_web', frontend: true, background: false, skill: true },
      { name: 'front_tool', frontend: true, background: true, skill: true },
      { name: 'read_web', frontend: true, background: false, skill: false },
    ]);
    expect(written).toEqual([
      { name: 'read_web', frontend: true, background: false, skill: false },
      { name: 'front_tool', frontend: true, background: true, skill: true },
    ]);
    expect(historyRows(ctx)).toBe(before + 1);
    expect(ctx.configCenter.get('tools', 'switchOverrides', {})).toMatchObject({
      calculate: { frontend: false, background: true, skill: true },
      read_web: { frontend: true, background: false, skill: false },
      front_tool: { frontend: true, background: true, skill: true },
    });
    expect(ctx.brain.toolExecutor.definitions().map((tool) => tool.function.name)).not.toContain('read_web');
    expect(events.map((event) => `${event.action}:${event.definition.function.name}`)).toEqual(['upsert:front_tool']);
    expect(ctx.toolRegistry.frontendDefinitions().map((definition) => definition.function.name)).toEqual(['front_tool']);
    // 空数组：不写库
    expect(gateway.setSwitchesBatch!([])).toEqual([]);
    expect(historyRows(ctx)).toBe(before + 1);
  });

  it('网关校验：非数组 / 缺字段 / 空名 / 超上限 → AdminValidationError，不写库', async () => {
    const ctx = await createCtx();
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    const before = historyRows(ctx);
    expect(() => gateway.setSwitchesBatch!(undefined)).toThrow(AdminValidationError);
    expect(() => gateway.setSwitchesBatch!({ name: 'shell' })).toThrow(AdminValidationError);
    expect(() => gateway.setSwitchesBatch!([{ name: 'shell', frontend: true, background: false }])).toThrow(/工具开关校验失败/);
    expect(() => gateway.setSwitchesBatch!([{ name: '  ', frontend: true, background: true, skill: true }])).toThrow(AdminValidationError);
    const tooMany = Array.from({ length: TOOL_SWITCHES_BATCH_MAX + 1 }, (_, index) => ({ name: `t${index}`, frontend: true, background: true, skill: true }));
    expect(() => gateway.setSwitchesBatch!(tooMany)).toThrow(AdminValidationError);
    expect(historyRows(ctx)).toBe(before);
  });

  it('tools.switchOverrides 由配置文件提供时拒写', async () => {
    const dir = tmpDir('cpm-batch-file-');
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ tools: { switchOverrides: { shell: { frontend: true, background: false, skill: true } } } }));
    const ctx = await createCtx(file);
    const gateway = createToolAdminGateway(ctx.toolRegistry);
    expect(gateway.listSwitches!(['shell'])[0]).toMatchObject({ background: false });
    expect(() => gateway.setSwitchesBatch!([{ name: 'read_web', frontend: true, background: true, skill: true }])).toThrow(ConfigValidationError);
    expect(ctx.configCenter.hasDb('tools', 'switchOverrides')).toBe(false);
  });
});
