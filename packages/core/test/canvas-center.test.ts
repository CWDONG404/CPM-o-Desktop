/**
 * canvas 中心单测：show（预设校验/custom 闸/收藏引用展开）、update_canvas 只换数据、
 * 收藏与复用（usage_count/去重）、用户事件（lastEvent/submitted/mailbox 回流/error 节流）、
 * 会话上限挤旧、网关 zod 防御、coerceCanvas 归一（与 admin-web normalizeCanvas 同批样本）。
 */
import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Context } from 'cordis';
import { AdminValidationError, BUS_TOPIC_CANVAS, coerceCanvas, type CanvasCenterEvent, type CanvasSpec } from '@cpmo/protocol';
import { MEMORY_DB } from '../src/constants';
import { SqliteService } from '../src/services/sqlite';
import { AgentBusService } from '../src/services/agent-bus';
import * as configCenterPlugin from '../src/plugins/config-center';
import * as canvasPlugin from '../src/plugins/canvas';
import { createCanvasGateway, createCanvasTools, type CanvasBrainLink } from '../src/plugins/canvas';

const contexts: Context[] = [];
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.stop();
});

async function createCtx(): Promise<Context> {
  const ctx = new Context();
  ctx.plugin(SqliteService, { path: MEMORY_DB });
  ctx.plugin(AgentBusService);
  ctx.plugin(configCenterPlugin);
  ctx.plugin(canvasPlugin);
  await ctx.start();
  contexts.push(ctx);
  return ctx;
}

/** 假 brain：记录 send 调用；latestActive 可配。 */
function fakeBrain(active?: string): CanvasBrainLink & { sent: Array<{ taskId: string; message: string }> } {
  const sent: Array<{ taskId: string; message: string }> = [];
  return {
    sent,
    send(taskId, message) {
      sent.push({ taskId, message });
      return { sent: true };
    },
    latestActive() {
      return active !== undefined ? { id: active } : undefined;
    },
  };
}

const BAR_DATA = { points: [{ label: 'Q1', value: 12 }, { label: 'Q2', value: 18 }] };
const SELECTION_DATA = { mode: 'single', options: [{ id: 'a', label: '方案 A' }, { id: 'b', label: '方案 B' }] };
const CODE = { html: '<div id="app"></div>', js: 'CANVAS.onData(function(d){});', height: 240 };

describe('show / update（渲染与数据分离）', () => {
  it('预设柱状图：合法数据展示成功；坏数据 AdminValidationError；未知模板报可用清单', async () => {
    const ctx = await createCtx();
    const events: CanvasCenterEvent[] = [];
    ctx.canvas.subscribe((event) => void events.push(event));
    const canvas = ctx.canvas.show({ template: 'bar', title: '季度销量', data: BAR_DATA }, { taskId: 't1', sessionId: 's1' });
    expect(canvas.template).toEqual({ kind: 'preset', preset: 'bar' });
    expect(canvas.taskId).toBe('t1');
    expect(events[0]).toMatchObject({ type: 'shown' });
    expect(ctx.canvas.list('s1')).toHaveLength(1);
    expect(() => ctx.canvas.show({ template: 'bar', title: '坏', data: { points: [] } })).toThrow(AdminValidationError);
    expect(() => ctx.canvas.show({ template: 'radar', title: 'x', data: BAR_DATA })).toThrow(/selection\/bar\/pie\/line\/custom/);
  });

  it('多序列图表数据（categories+series）合法；selection 数据形状受校验', async () => {
    const ctx = await createCtx();
    const multi = { categories: ['一月', '二月'], series: [{ name: '甲', values: [1, 2] }, { name: '乙', values: [3, 4] }] };
    expect(ctx.canvas.show({ template: 'line', title: '双线', data: multi }).canvasId).toMatch(/^cv_/);
    expect(ctx.canvas.show({ template: 'selection', title: '选型', data: SELECTION_DATA }).interactive).toBe(true);
    expect(() => ctx.canvas.show({ template: 'selection', title: '坏', data: { options: [] } })).toThrow(AdminValidationError);
  });

  it('custom：缺 code 拒绝；超体积拒绝并提示走 data；allowCustomCode=false 拒绝', async () => {
    const ctx = await createCtx();
    expect(() => ctx.canvas.show({ template: 'custom', title: '无码' })).toThrow(/需要 code/);
    ctx.configCenter.set('canvas', 'customCodeMaxKb', 4);
    expect(() => ctx.canvas.show({ template: 'custom', title: '超限', code: { html: 'x'.repeat(5 * 1024) } })).toThrow(/超上限/);
    ctx.configCenter.set('canvas', 'allowCustomCode', false);
    expect(() => ctx.canvas.show({ template: 'custom', title: '关闸', code: CODE })).toThrow(/已关闭/);
  });

  it('update_canvas 只换数据保留渲染源；replace_canvas_id 原位翻新（保 canvasId 与 createdAt）', async () => {
    const ctx = await createCtx();
    const canvas = ctx.canvas.show({ template: 'bar', title: '销量', data: BAR_DATA });
    expect(canvas.dataVersion).toBe(1);
    const updated = ctx.canvas.updateData(canvas.canvasId, { points: [{ label: 'Q3', value: 30 }] }, '新销量');
    expect(updated.canvasId).toBe(canvas.canvasId);
    expect(updated.template).toEqual(canvas.template);
    expect(updated.title).toBe('新销量');
    expect(updated.dataVersion).toBe(2);
    expect(() => ctx.canvas.updateData(canvas.canvasId, { points: [] })).toThrow(AdminValidationError);
    expect(() => ctx.canvas.updateData('cv_missing', BAR_DATA)).toThrow(/找不到画布/);
    const replaced = ctx.canvas.show({ template: 'custom', title: '改自定义', code: CODE, replace_canvas_id: canvas.canvasId });
    expect(replaced.canvasId).toBe(canvas.canvasId);
    expect(replaced.createdAt).toBe(canvas.createdAt);
    expect(replaced.template.kind).toBe('custom');
    expect(replaced.dataVersion).toBe(3);
  });

  it('会话内活跃画布超上限只裁内存工作集：历史台账（DB）保全量，不发 removed', async () => {
    const ctx = await createCtx();
    ctx.configCenter.set('canvas', 'maxPerSession', 2);
    const events: CanvasCenterEvent[] = [];
    ctx.canvas.subscribe((event) => void events.push(event));
    ctx.canvas.show({ template: 'bar', title: '一', data: BAR_DATA, session_id: 's1' });
    ctx.canvas.show({ template: 'bar', title: '二', data: BAR_DATA, session_id: 's1' });
    ctx.canvas.show({ template: 'bar', title: '三', data: BAR_DATA, session_id: 's1' });
    // 历史会话看得到画布：list 走 DB，全量三张都在
    expect(ctx.canvas.list('s1').map((canvas) => canvas.title)).toEqual(['一', '二', '三']);
    expect(events.filter((event) => event.type === 'removed')).toHaveLength(0);
  });
});

describe('收藏模板与复用', () => {
  it('收藏 custom 画布→建模板；tpl:<id> 复用展开 resolved 并计 usage；坏引用报在册查询', async () => {
    const ctx = await createCtx();
    const canvas = ctx.canvas.show({ template: 'custom', title: '倒计时', code: CODE, data: { seconds: 60 } });
    const record = ctx.canvas.favorite(canvas.canvasId, '倒计时模板');
    expect(record.name).toBe('倒计时模板');
    expect(record.source).toEqual({ kind: 'custom', code: CODE });
    expect(record.dataExample).toEqual({ seconds: 60 });
    const reused = ctx.canvas.show({ template: `tpl:${record.id}`, title: '再来一局', data: { seconds: 30 } });
    expect(reused.template).toEqual({ kind: 'library', templateId: record.id, resolved: { kind: 'custom', code: CODE } });
    expect(ctx.canvas.templateGet(record.id)?.usageCount).toBe(1);
    expect(() => ctx.canvas.show({ template: 'tpl:none', title: 'x' })).toThrow(/list_canvas_templates/);
  });

  it('收藏预设画布：复用仍按预设校验数据；library 实例再收藏返回既有记录（可改名）', async () => {
    const ctx = await createCtx();
    const canvas = ctx.canvas.show({ template: 'pie', title: '占比', data: BAR_DATA });
    const record = ctx.canvas.favorite(canvas.canvasId);
    expect(record.name).toBe('占比');
    expect(record.source).toEqual({ kind: 'preset', preset: 'pie' });
    expect(() => ctx.canvas.show({ template: `tpl:${record.id}`, title: '坏数据', data: { points: [] } })).toThrow(AdminValidationError);
    const reused = ctx.canvas.show({ template: `tpl:${record.id}`, title: '新占比', data: BAR_DATA });
    const again = ctx.canvas.favorite(reused.canvasId, '改名占比');
    expect(again.id).toBe(record.id);
    expect(again.name).toBe('改名占比');
    // 用户模板只此一份（官方内置模板另算——tpl_official_* 随迁移种子在库）
    expect(ctx.canvas.templates().filter((item) => !item.id.startsWith('tpl_official_'))).toHaveLength(1);
  });

  it('favorite 缺省取最近一张；无画布报错；改名/删除生效', async () => {
    const ctx = await createCtx();
    expect(() => ctx.canvas.favorite(undefined)).toThrow(/没有可收藏/);
    ctx.canvas.show({ template: 'bar', title: '早', data: BAR_DATA });
    const late = ctx.canvas.show({ template: 'line', title: '晚', data: BAR_DATA });
    const record = ctx.canvas.favorite(undefined);
    expect(record.source).toEqual({ kind: 'preset', preset: 'line' });
    expect(record.name).toBe('晚');
    expect(ctx.canvas.renameTemplate(record.id, '晚场折线')?.name).toBe('晚场折线');
    expect(ctx.canvas.removeTemplate(record.id)).toBe(true);
    expect(ctx.canvas.removeTemplate(record.id)).toBe(false);
    void late;
  });

  it('手建/编辑模板：免数据画板可直接复用；编辑子集生效；坏形状与超体积拒绝', async () => {
    const ctx = await createCtx();
    // 免数据自足画板（教学演示）：dataExample 缺省 = null
    const demo = ctx.canvas.createTemplate({ name: '单摆演示', source: { kind: 'custom', code: CODE } });
    expect(demo.dataExample).toBeNull();
    const reused = ctx.canvas.show({ template: `tpl:${demo.id}`, title: '课堂演示' });
    expect(reused.template.kind).toBe('library');
    // 编辑：只改名字不动源；改 dataExample（键存在才更新）
    const renamed = ctx.canvas.updateTemplate(demo.id, { name: '单摆（改）' });
    expect(renamed?.name).toBe('单摆（改）');
    expect(renamed?.source).toEqual({ kind: 'custom', code: CODE });
    const withExample = ctx.canvas.updateTemplate(demo.id, { dataExample: { g: 9.8 } });
    expect(withExample?.dataExample).toEqual({ g: 9.8 });
    expect(ctx.canvas.updateTemplate(demo.id, { name: '再改' })?.dataExample).toEqual({ g: 9.8 });
    expect(ctx.canvas.updateTemplate('tpl_none', { name: 'x' })).toBeUndefined();
    expect(() => ctx.canvas.createTemplate({ name: '', source: { kind: 'preset', preset: 'bar' } })).toThrow(AdminValidationError);
    ctx.configCenter.set('canvas', 'customCodeMaxKb', 4);
    expect(() => ctx.canvas.createTemplate({ name: '超限', source: { kind: 'custom', code: { html: 'x'.repeat(5 * 1024) } } })).toThrow(/超上限/);
  });
});

describe('用户事件回流', () => {
  it('事件记 lastEvent；final→submitted；回流归属任务 mailbox；error 每画布只回流一条', async () => {
    const ctx = await createCtx();
    const brain = fakeBrain();
    ctx.canvas.attachBrain(brain);
    const canvas = ctx.canvas.show({ template: 'selection', title: '选型', data: SELECTION_DATA }, { taskId: 't1', sessionId: 's1' });
    const outcome = ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'select', payload: { selected: ['a'] }, final: true });
    expect(outcome).toEqual({ accepted: true, forwarded: true });
    const updated = ctx.canvas.list('s1')[0];
    expect(updated?.state).toBe('submitted');
    expect(updated?.lastEvent?.action).toBe('select');
    // 用户操作绝不动 dataVersion（否则前端沙盒把提交回声当数据更新，模板会自重置——「结束一闪而过」bug）
    expect(updated?.dataVersion).toBe(canvas.dataVersion);
    expect(brain.sent[0]?.taskId).toBe('t1');
    expect(brain.sent[0]?.message).toContain('【画布事件】');
    expect(brain.sent[0]?.message).toContain('已提交');
    ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'error', payload: { message: 'boom' } });
    ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'error', payload: { message: 'boom again' } });
    expect(brain.sent.filter((item) => item.message.includes('error'))).toHaveLength(1);
  });

  it('归属任务已收尾→退回会话最新活跃任务；interactive=false 或开关关不回流；未知画布拒绝', async () => {
    const ctx = await createCtx();
    const brain = fakeBrain('t9');
    brain.send = (taskId, message) => {
      brain.sent.push({ taskId, message });
      return { sent: taskId === 't9' };
    };
    ctx.canvas.attachBrain(brain);
    const canvas = ctx.canvas.show({ template: 'bar', title: '图', data: BAR_DATA }, { taskId: 't_dead', sessionId: 's1' });
    expect(ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'click' }).forwarded).toBe(true);
    expect(brain.sent.map((item) => item.taskId)).toEqual(['t_dead', 't9']);
    const still = ctx.canvas.show({ template: 'bar', title: '静态', data: BAR_DATA, interactive: false });
    expect(ctx.canvas.handleUserEvent(still.canvasId, { action: 'click' }).forwarded).toBe(false);
    ctx.configCenter.set('canvas', 'mailboxEventsEnabled', false);
    expect(ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'click' }).forwarded).toBe(false);
    expect(ctx.canvas.handleUserEvent('cv_none', { action: 'click' })).toMatchObject({ accepted: false });
  });

  it('总线发布 shown/updated（body_ref=canvasId，session_id 透传）', async () => {
    const ctx = await createCtx();
    const summaries: string[] = [];
    ctx.bus.subscribe(BUS_TOPIC_CANVAS, (message) => void summaries.push(`${message.summary}@${message.session_id ?? ''}`), { subscriber: 'test:canvas' });
    const canvas = ctx.canvas.show({ template: 'bar', title: '图', data: BAR_DATA, session_id: 's1' });
    ctx.canvas.handleUserEvent(canvas.canvasId, { action: 'click' });
    // 总线投递异步（订阅回调不与 publish 同 tick）
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(summaries).toEqual(['shown:preset@s1', 'updated:preset@s1']);
  });
});

describe('网关与 brain 工具面', () => {
  it('gateway.event zod 防御坏形状；show 直入（调试路由）走同一校验', async () => {
    const ctx = await createCtx();
    const gateway = createCanvasGateway(ctx.canvas);
    const canvas = gateway.show({ template: 'bar', title: '调试', data: BAR_DATA, session_id: 's1' });
    expect(gateway.list('s1')).toHaveLength(1);
    expect(gateway.event(canvas.canvasId, { action: '' } as never)).toMatchObject({ accepted: false });
    expect(gateway.event(canvas.canvasId, { action: 'click' })).toMatchObject({ accepted: true });
    expect(() => gateway.show({ template: 'bar', title: '', data: BAR_DATA })).toThrow(AdminValidationError);
  });

  it('show_canvas 工具：成功回 canvas_id；失败折叠为 spoken 不抛；描述内嵌收藏模板名单', async () => {
    const ctx = await createCtx();
    const tools = createCanvasTools(ctx.canvas);
    const showTool = tools.find((tool) => tool.definition.function.name === 'show_canvas');
    expect(showTool).toBeDefined();
    const ok = await showTool!.execute({ template: 'bar', title: '销量', data: BAR_DATA }, { taskId: 't1', sessionId: 's1' });
    expect(ok.spoken).toMatch(/canvas_id=cv_/);
    const bad = await showTool!.execute({ template: 'bar', title: '坏', data: {} }, { taskId: 't1' });
    expect(bad.spoken).toContain('[画布失败]');
    ctx.canvas.favorite(undefined, '销量模板');
    expect(showTool!.definition.function.description).toContain('销量模板');
  });

  it('update/favorite/list 工具口播闭环（复现指引带 tpl:<id>）', async () => {
    const ctx = await createCtx();
    const tools = createCanvasTools(ctx.canvas);
    const byName = new Map(tools.map((tool) => [tool.definition.function.name, tool]));
    const shown = ctx.canvas.show({ template: 'line', title: '走势', data: BAR_DATA }, { taskId: 't1' });
    const updated = await byName.get('update_canvas')!.execute({ canvas_id: shown.canvasId, data: BAR_DATA }, { taskId: 't1' });
    expect(updated.spoken).toContain('[画布已更新]');
    const favorited = await byName.get('favorite_canvas')!.execute({}, { taskId: 't1' });
    expect(favorited.spoken).toMatch(/tpl:tpl_/);
    const listed = await byName.get('list_canvas_templates')!.execute({}, { taskId: 't1' });
    expect(listed.spoken).toContain('走势');
    expect(listed.spoken).toContain('数据示例');
  });
});

// ─── 官方模板与持久化 ─────────────────────────────────────────

describe('官方模板（迁移种子 + 一键恢复）', () => {
  it('随迁移种子 5 个官方模板；删除后不复活；恢复补回被删 + 覆盖被改（用户模板不受影响）', async () => {
    const ctx = await createCtx();
    const officials = ctx.canvas.templates().filter((item) => item.id.startsWith('tpl_official_'));
    expect(officials).toHaveLength(5);
    expect(officials.map((item) => item.id).sort()).toEqual(['tpl_official_bar', 'tpl_official_line', 'tpl_official_pie', 'tpl_official_selection', 'tpl_official_sine']);
    // 免数据自足画板：正弦波演示 dataExample=null
    expect(officials.find((item) => item.id === 'tpl_official_sine')?.dataExample).toBeNull();
    // 删一个、改一个、建一个用户模板
    expect(ctx.canvas.removeTemplate('tpl_official_pie')).toBe(true);
    ctx.canvas.updateTemplate('tpl_official_bar', { name: '我改过的柱状图' });
    const mine = ctx.canvas.createTemplate({ name: '我的模板', source: { kind: 'preset', preset: 'line' }, dataExample: { points: [{ label: 'x', value: 1 }] } });
    // 恢复：被删的回来、被改的覆盖回官方名；用户模板原样
    const restored = ctx.canvas.restoreOfficialTemplates();
    expect(restored).toHaveLength(5);
    expect(ctx.canvas.templateGet('tpl_official_pie')).toBeDefined();
    expect(ctx.canvas.templateGet('tpl_official_bar')?.name).toBe('柱状图');
    expect(ctx.canvas.templateGet(mine.id)?.name).toBe('我的模板');
  });

  it('恢复保留 usage_count（复用统计不清零）', async () => {
    const ctx = await createCtx();
    ctx.canvas.show({ template: 'tpl:tpl_official_bar', title: '用一次', data: { points: [{ label: 'a', value: 1 }] } });
    expect(ctx.canvas.templateGet('tpl_official_bar')?.usageCount).toBe(1);
    ctx.canvas.restoreOfficialTemplates();
    expect(ctx.canvas.templateGet('tpl_official_bar')?.usageCount).toBe(1);
  });
});

describe('实例持久化（历史会话看得到画布）', () => {
  it('重启（同库新进程）后：实例可列可更新、favorite 缺省仍能找到最近画布、被删官方模板不复活', async () => {
    const file = path.join(os.tmpdir(), `cpm-canvas-persist-${Date.now()}.db`);
    try {
      const first = new Context();
      first.plugin(SqliteService, { path: file });
      first.plugin(AgentBusService);
      first.plugin(configCenterPlugin);
      first.plugin(canvasPlugin);
      await first.start();
      const shown = first.canvas.show({ template: 'bar', title: '重启前的图', data: BAR_DATA, session_id: 's_hist' });
      first.canvas.handleUserEvent(shown.canvasId, { action: 'point', payload: { label: 'Q1' } });
      first.canvas.removeTemplate('tpl_official_sine');
      await first.stop();

      const second = new Context();
      second.plugin(SqliteService, { path: file });
      second.plugin(AgentBusService);
      second.plugin(configCenterPlugin);
      second.plugin(canvasPlugin);
      await second.start();
      // 历史会话画布还在（含最近一次交互痕迹）
      const listed = second.canvas.list('s_hist');
      expect(listed).toHaveLength(1);
      expect(listed[0]?.title).toBe('重启前的图');
      expect(listed[0]?.lastEvent?.action).toBe('point');
      // 重启后仍可只换数据（dataVersion 续增）与缺省收藏
      const updated = second.canvas.updateData(shown.canvasId, { points: [{ label: 'Q2', value: 9 }] });
      expect(updated.dataVersion).toBe(shown.dataVersion + 1);
      expect(second.canvas.favorite(undefined).name).toBe('重启前的图');
      // 官方种子只种一次：删掉的不因重启复活（恢复得走 restoreOfficialTemplates）
      expect(second.canvas.templateGet('tpl_official_sine')).toBeUndefined();
      await second.stop();
    } finally {
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${file}${suffix}`, { force: true });
    }
  });
});

// ─── coerceCanvas 归一（与 apps/admin-web/test/canvas-normalize.test.ts 同批样本） ───

export const CANVAS_COERCE_SAMPLES: Record<string, unknown> = {
  preset: { canvasId: 'cv_1', title: '图', template: { kind: 'preset', preset: 'bar' }, data: BAR_DATA, interactive: true, state: 'active', createdAt: 1, updatedAt: 1 },
  custom: { canvasId: 'cv_2', title: '页', template: { kind: 'custom', code: { html: '<b>x</b>' } }, data: null, interactive: true, state: 'submitted', createdAt: 1, updatedAt: 2 },
  library: {
    canvasId: 'cv_3',
    title: '复用',
    template: { kind: 'library', templateId: 'tpl_1', resolved: { kind: 'preset', preset: 'pie' } },
    data: BAR_DATA,
    interactive: false,
    state: 'archived',
    createdAt: 1,
    updatedAt: 3,
  },
};

describe('coerceCanvas（协议层归一化）', () => {
  it('三类模板引用的合法样本全部通过', () => {
    for (const [key, sample] of Object.entries(CANVAS_COERCE_SAMPLES)) {
      const coerced = coerceCanvas(sample);
      expect(coerced, `样本 ${key} 应通过`).not.toBeNull();
      expect((coerced as CanvasSpec).canvasId).toBe((sample as CanvasSpec).canvasId);
      // 旧载荷缺 dataVersion：coerce 补 0（与前端 normalizeCanvas 同口径）
      expect((coerced as CanvasSpec).dataVersion).toBe(0);
    }
  });

  it('坏样本一律 null 不抛：缺 id/坏 state/坏模板引用/非对象', () => {
    const base = CANVAS_COERCE_SAMPLES.preset as Record<string, unknown>;
    expect(coerceCanvas({ ...base, canvasId: '' })).toBeNull();
    expect(coerceCanvas({ ...base, state: 'gone' })).toBeNull();
    expect(coerceCanvas({ ...base, template: { kind: 'preset', preset: 'radar' } })).toBeNull();
    expect(coerceCanvas({ ...base, template: { kind: 'library', templateId: 'x' } })).toBeNull();
    expect(coerceCanvas(null)).toBeNull();
    expect(coerceCanvas([])).toBeNull();
    expect(coerceCanvas('canvas')).toBeNull();
  });
});
