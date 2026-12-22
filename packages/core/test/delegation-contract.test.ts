/**
 * 单工具委派契约（delegate_task 一个函数承载 发起 / 追加 / 换题 / 取消 / 查进度）：
 * 去重、多管道恰好闭合一次、遗留开关无效、固定协议保底。
 * 参数化跑两遍：委派路由器关闭（旧行为）与开启但没有判定模型（规则回落）——两者对这些用例必须完全一致；
 * 路由器开启且有判定模型时的五种判定见 delegation-router.test.ts。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  advance,
  cleanupHarnesses,
  createHarness as createBaseHarness,
  final,
  tick,
  toolRound,
  type HarnessOptions,
} from './delegation-harness';

afterEach(cleanupHarnesses);

/** 当前参数化分组的路由器模式（各 describe.each 分组的 beforeEach 设定）。 */
let routerMode: 'off' | 'fallback' = 'off';
const createHarness = (options: HarnessOptions = {}) => createBaseHarness({ router: routerMode, ...options });

const ROUTER_MODES = [
  ['路由器关闭（旧行为）', 'off'],
  ['路由器开启·无判定模型（规则回落）', 'fallback'],
] as const;

describe.each(ROUTER_MODES)('single delegation contract · %s', (_label, mode) => {
  beforeEach(() => {
    routerMode = mode;
    // card 六型对象分支一字不动；展示入口并入后 anyOf 多一枝 {type:'null'}（card 可填 null）
    const cardAnyOf =
      (showCard?.function.parameters as { properties?: { card?: { anyOf?: Array<{ type?: unknown }> } } }).properties
        ?.card?.anyOf ?? [];
    expect(cardAnyOf.filter((branch) => branch.type === 'object')).toHaveLength(6);
    [{ message: ' New message ', request: 'Old request', mode: ' legacy ' }, 'New message'],
    [{ message: ' ', request: ' Legacy request ' }, 'Legacy request'],
    [{ request: 'Legacy only' }, 'Legacy only'],
    [' Plain text ', 'Plain text'],
  ] as const)('normalizes message and accepts existing input %j', async (args, expected) => {
    // mode 参数已收敛（delegate 恒 default）：老 mode 字段被忽略，不再出现在请求里
    expect(h.ctx.brain.list()[0]).toMatchObject({ request: expected, mode: 'default' });
    // 任务正文 = 请求本身 + 尾注（运行时上下文只进 uncached tail，§14.12）
    const body = h.llm.requests[0]!.find((message) => message.role === 'user')?.content ?? '';
    expect(body.split('\n\n[会话运行时上下文]')[0]).toBe(expected);
  it.each(['', ' ', '{}', '{"message":false}', '{"message":" "}'])('no message at all (%s) is a progress query: answers without creating a task, no parameter error', async (args) => {
    const h = await createHarness();
    h.delegate('query', args);
    expect(h.ctx.brain.list()).toHaveLength(0);
    expect(h.llm.requests).toHaveLength(0);
    expect(h.results()).toHaveLength(1);
    expect(h.results()[0]!.result).not.toContain('参数错误');
    expect(h.results()[0]!.result).toContain('现在没有在办的后台任务');
  });

  it.each(['null', '[]', '123', '"text"'])('rejects non-object input %s without creating a task', async (args) => {
    expect(JSON.parse(h.results()[0]!.result)).toEqual({ ok: false, error: '工具已停用，请使用 delegate_task（查进度只带 task_id）' });
  it('delegate_task 查询形态：只带 task_id 回一句可口播的进度话且不建任务；两样都不带（{}）也按查进度回答，不报参数错', async () => {
    const h = await createHarness({ progress: true });
    h.delegate('first', { message: 'Keep running' });
    const task = h.ctx.brain.list()[0]!;
    // 只带 task_id（无 message）→ 只读查询：回一句进度话（≤60 字、不是 JSON），任务数不变
    h.call('delegate_task', 'probe', { task_id: task.id });
    const probe = h.resultOf('probe')!;
    expect(probe.trim().startsWith('{')).toBe(false);
    expect(probe).toContain('还在办：刚开始处理，已用');
    expect(h.ctx.brain.list()).toHaveLength(1);
    expect(h.ctx.brain.observe(task.id)?.status).toBe('running');
    // 编一个 task_id（前台拿不到真实任务号时常见）：不报「找不到」，改说本会话在办的任务
    // （同一任务刚问过、进度没变：只回中性的「和刚才说的一样」）
    h.call('delegate_task', 'probe_made_up', { task_id: 'task_made_up' });
    expect(h.resultOf('probe_made_up')).toContain('进度和刚才说的一样');
    // 两样都不带（{}）→ 也按查进度回答本会话在办的任务（不报参数错误、不当成委派）
    h.call('delegate_task', 'empty', {});
    expect(h.results().find((result) => result.tool_call_id === 'empty')!.result).not.toContain('参数错误');
    expect(h.results().find((result) => result.tool_call_id === 'empty')!.result).toContain('进度和刚才说的一样');
    expect(h.ctx.brain.list()).toHaveLength(1);
  });

    // 进度查询已并入 delegate_task：工具面不再有独立函数，老控制工具同样不暴露
    expect(names).toContain('delegate_task');
    expect(names).not.toContain('query_task_progress');
    // 查询形态：delegate_task 只带 task_id（不带 message）→ 一句进度话（在做什么/拿到了什么/已用多久）
    h.call('delegate_task', 'query', { task_id: task.id });
    // 进度话不念轮次与英文工具名（2026-10-15：「第六轮」被照念、用户听不出在做什么）
    expect(h.resultOf('query')).toMatch(/还在办：.+已用\d+秒。/);
    expect(h.resultOf('query')).not.toMatch(/第\d+轮|no_such_tool/);
    // 结构化进度仍由后端只读接口提供（任务页 / 对外 API 用）
    expect(h.ctx.brain.queryProgress({ task_id: task.id })).toMatchObject({
    h.call('delegate_task', 'query_done', { task_id: task.id });
    expect(h.resultOf('query_done')).toContain('已经办完了：Shanghai answer');
    expect(h.ctx.brain.queryProgress({ task_id: task.id })).toMatchObject({
    // 自定义任务提示词排在双工协议之后（2026-10-16 起）：预算放到 3000 才轮得到它，见 delegation-harness longPrompt
    // 2026-10-16 版协议：查进度也走带 message 的委派（旧版「不要调用 delegation_control」一句已去掉）
    expect(initText).toContain('进度查询需要进行一次查询委派');
