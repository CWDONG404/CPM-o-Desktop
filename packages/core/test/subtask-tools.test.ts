/**
 * 子任务查 / 停工具（subtask_status / subtask_detail / cancel_subtask）与子任务工具集收窄（narrowSubtaskTools）
 * 的单测：注入 stub host（不起真 BrainCenter），验证三工具的参数校验、作用域（只认本任务子任务）、输出格式，
 * 以及 tools / profile 收窄的代数（父集 − 阻断集，再按 tools / profile）。
 */
import { describe, expect, it } from 'vitest';
import type { BrainTaskMessage, BrainTaskProgress } from '@cpmo/protocol';
import type { BrainToolContext } from '../src/plugins/brain/tools';
import {
  createCancelSubtaskTool,
  createSubtaskDetailTool,
  createSubtaskManagementTools,
  createSubtaskStatusTool,
  type SubtaskQueryHost,
  type SubtaskRecord,
} from '../src/plugins/brain/subtask-tools';
import { SUBTASK_RESEARCH_TOOLS, narrowSubtaskTools } from '../src/plugins/brain/subtasks';

const PARENT = 'task_parent01';
const ctx = (taskId: string = PARENT): BrainToolContext => ({ taskId });

function rec(id: string, over: Partial<SubtaskRecord> = {}): SubtaskRecord {
  const now = 1_000_000;
  return { id, request: `子目标 ${id}`, status: 'running', rounds: 1, parentTaskId: PARENT, createdAt: now, updatedAt: now, ...over };
}
function prog(over: Partial<BrainTaskProgress> = {}): BrainTaskProgress {
  return { round: 2, maxRounds: 20, phase: 'tool', tool: 'web_search', elapsedMs: 5_000, ts: 1_005_000, ...over };
}
function msg(content: string): BrainTaskMessage {
  return { seq: 1, taskId: 'x', role: 'assistant', kind: 'tool_call', content, iteration: 1, ts: 1_004_000 };
}

interface StubConfig {
  records?: SubtaskRecord[];
  progress?: Record<string, BrainTaskProgress>;
  messages?: Record<string, BrainTaskMessage>;
  cancelResult?: boolean;
}
type StubHost = SubtaskQueryHost & { cancelCalls: Array<{ id: string; reason: string }> };
function makeHost(cfg: StubConfig = {}): StubHost {
  const byId = new Map((cfg.records ?? []).map((r) => [r.id, r] as const));
  const cancelCalls: Array<{ id: string; reason: string }> = [];
  return {
    cancelCalls,
    subtasksOf: (parentId) => (cfg.records ?? []).filter((r) => r.parentTaskId === parentId),
    lookupTask: (id) => byId.get(id),
    latestProgress: (id) => cfg.progress?.[id],
    latestMessage: (id) => cfg.messages?.[id],
    cancel: (id, opts) => {
      cancelCalls.push({ id, reason: opts.reason });
      return cfg.cancelResult ?? true;
    },
  };
}

describe('createSubtaskManagementTools', () => {
  it('打包出三个工具，工具名固定', () => {
    const tools = createSubtaskManagementTools(makeHost());
    expect(tools.map((t) => t.definition.function.name)).toEqual(['subtask_status', 'subtask_detail', 'cancel_subtask']);
    for (const tool of tools) expect(tool.availability?.().status).toBe('ok');
  });
});

describe('subtask_status（只读）', () => {
  it('没有子任务时给出「还没派过」引导', async () => {
    const tool = createSubtaskStatusTool(makeHost());
    const out = await tool.execute({}, ctx());
    expect(out.spoken).toContain('还没派过子任务');
    expect(out.spoken).toContain('run_subtask');
  });

  it('一句话计数 + 运行中/排队中/最近结束分区 + 底部提示', async () => {
    const host = makeHost({
      records: [
        rec('task_run00001', { status: 'running', createdAt: 1_000_000 }),
        rec('task_queue0001', { status: 'pending', createdAt: 1_000_000 }),
        rec('task_done00001', { status: 'done', result: '甲公司 2025 营收 100 亿', updatedAt: 1_010_000 }),
        rec('task_fail00001', { status: 'failed', error: '模型超时', updatedAt: 1_009_000 }),
      ],
      progress: { task_run00001: prog({ note: '正在搜营收数据' }) },
    });
    const out = await createSubtaskStatusTool(host).execute({}, ctx());
    expect(out.spoken).toContain('共 4 个');
    expect(out.spoken).toContain('运行中 1');
    expect(out.spoken).toContain('排队 1');
    expect(out.spoken).toContain('已完成 1');
    expect(out.spoken).toContain('失败 1');
    // 运行中一行带进度摘要与轮次
    expect(out.spoken).toContain('task_run00001');
    expect(out.spoken).toContain('第 2/20 轮');
    expect(out.spoken).toContain('正在搜营收数据');
    // 排队一行
    expect(out.spoken).toContain('task_queue0001');
    expect(out.spoken).toContain('排队中');
    // 最近结束带结果 / 原因
    expect(out.spoken).toContain('甲公司 2025 营收 100 亿');
    expect(out.spoken).toContain('模型超时');
    expect(out.spoken).toContain('subtask_detail');
    expect(out.spoken).toContain('cancel_subtask');
  });

  it('只列当前任务的子任务（别的父任务的不出现）', async () => {
    const host = makeHost({
      records: [rec('task_mine00001', { status: 'running' }), rec('task_other0001', { status: 'running', parentTaskId: 'task_other99' })],
    });
    const out = await createSubtaskStatusTool(host).execute({}, ctx());
    expect(out.spoken).toContain('task_mine00001');
    expect(out.spoken).not.toContain('task_other0001');
    expect(out.spoken).toContain('共 1 个');
  });

  it('坏参数（limit 越界）回参数错误', async () => {
    const out = await createSubtaskStatusTool(makeHost()).execute({ limit: 0 }, ctx());
    expect(out.spoken).toContain('[参数错误]');
  });
});

describe('subtask_detail（只读）', () => {
  it('缺 child_id / 格式不对 → 参数错误', async () => {
    const tool = createSubtaskDetailTool(makeHost());
    expect((await tool.execute({}, ctx())).spoken).toContain('[参数错误]');
    expect((await tool.execute({ child_id: '帮我查一下' }, ctx())).spoken).toContain('[参数错误]');
  });

  it('不存在 → 未找到', async () => {
    const out = await createSubtaskDetailTool(makeHost()).execute({ child_id: 'task_missing01' }, ctx());
    expect(out.spoken).toContain('[未找到]');
  });

  it('别的任务的子任务 → 拒绝（作用域边界）', async () => {
    const host = makeHost({ records: [rec('task_foreign01', { parentTaskId: 'task_other99' })] });
    const out = await createSubtaskDetailTool(host).execute({ child_id: 'task_foreign01' }, ctx());
    expect(out.spoken).toContain('不是本任务的子任务');
  });

  it('已完成 → 头部 + 子目标 + 结果正文', async () => {
    const host = makeHost({
      records: [rec('task_done00002', { status: 'done', request: '查甲公司营收', result: '2025 营收 100 亿元', createdAt: 1_000_000, updatedAt: 1_010_000 })],
    });
    const out = await createSubtaskDetailTool(host).execute({ child_id: 'task_done00002' }, ctx());
    expect(out.spoken).toContain('task_done00002');
    expect(out.spoken).toContain('已完成');
    expect(out.spoken).toContain('查甲公司营收');
    expect(out.spoken).toContain('—— 结果 ——');
    expect(out.spoken).toContain('2025 营收 100 亿元');
  });

  it('运行中 → 当前进度 + 最近一步', async () => {
    const host = makeHost({
      records: [rec('task_run00002', { status: 'running' })],
      progress: { task_run00002: prog({ phase: 'tool', tool: 'web_search', note: '正在检索' }) },
      messages: { task_run00002: msg('web_search {"q":"甲公司营收"}') },
    });
    const out = await createSubtaskDetailTool(host).execute({ child_id: 'task_run00002' }, ctx());
    expect(out.spoken).toContain('当前：正在执行 web_search');
    expect(out.spoken).toContain('最近一步：web_search');
  });

  it('失败 → 原因段', async () => {
    const host = makeHost({ records: [rec('task_fail00002', { status: 'failed', error: '模型服务出错' })] });
    const out = await createSubtaskDetailTool(host).execute({ child_id: 'task_fail00002' }, ctx());
    expect(out.spoken).toContain('—— 原因 ——');
    expect(out.spoken).toContain('模型服务出错');
  });
});

describe('cancel_subtask', () => {
  it('缺 child_id → 参数错误', async () => {
    const out = await createCancelSubtaskTool(makeHost()).execute({}, ctx());
    expect(out.spoken).toContain('[参数错误]');
  });

  it('不存在 → 未找到；别的任务的 → 拒绝', async () => {
    expect((await createCancelSubtaskTool(makeHost()).execute({ child_id: 'task_missing02' }, ctx())).spoken).toContain('[未找到]');
    const host = makeHost({ records: [rec('task_foreign02', { parentTaskId: 'task_other99' })] });
    expect((await createCancelSubtaskTool(host).execute({ child_id: 'task_foreign02' }, ctx())).spoken).toContain('不是本任务的子任务');
  });

  it('已结束 → 无需停止，不调 cancel', async () => {
    const host = makeHost({ records: [rec('task_done00003', { status: 'done' })] });
    const out = await createCancelSubtaskTool(host).execute({ child_id: 'task_done00003' }, ctx());
    expect(out.spoken).toContain('[无需停止]');
    expect(host.cancelCalls).toHaveLength(0);
  });

  it('排队中 → 移出队列；running → 正在收尾；都说明父任务不受影响；回显原因', async () => {
    const host = makeHost({
      records: [rec('task_queue0002', { status: 'pending', request: '查乙公司' }), rec('task_run00003', { status: 'running', request: '查丙公司' })],
    });
    const queued = await createCancelSubtaskTool(host).execute({ child_id: 'task_queue0002', reason: '方向跑偏' }, ctx());
    expect(queued.spoken).toContain('移出队列');
    expect(queued.spoken).toContain('父任务不受影响');
    expect(queued.spoken).toContain('方向跑偏');

    const running = await createCancelSubtaskTool(host).execute({ child_id: 'task_run00003' }, ctx());
    expect(running.spoken).toContain('正在收尾');
    expect(running.spoken).toContain('父任务不受影响');

    expect(host.cancelCalls).toEqual([
      { id: 'task_queue0002', reason: 'user_stop' },
      { id: 'task_run00003', reason: 'user_stop' },
    ]);
  });

  it('停止中 → 回报正在停止，不重复调 cancel', async () => {
    const host = makeHost({ records: [rec('task_stop00001', { status: 'cancelling' })] });
    const out = await createCancelSubtaskTool(host).execute({ child_id: 'task_stop00001' }, ctx());
    expect(out.spoken).toContain('正在停止中');
    expect(host.cancelCalls).toHaveLength(0);
  });

  it('cancel 竞态返回 false → 未停止（刚好已结束）', async () => {
    const host = makeHost({ records: [rec('task_race00001', { status: 'running' })], cancelResult: false });
    const out = await createCancelSubtaskTool(host).execute({ child_id: 'task_race00001' }, ctx());
    expect(out.spoken).toContain('[未停止]');
  });
});

describe('narrowSubtaskTools（父集 − 阻断集，再按 tools / profile）', () => {
  const parent = ['shell', 'run_agent', 'web_search', 'file_read', 'file_write', 'search_memory', 'ask_user', 'run_subtask'];
  const sorted = (set: Set<string>): string[] => [...set].sort();

  it('不传 = 现状：父集剔除 ask_user / run_subtask', () => {
    expect(sorted(narrowSubtaskTools(parent, {}))).toEqual(['file_read', 'file_write', 'run_agent', 'search_memory', 'shell', 'web_search']);
  });

  it('profile=exec 等同不收窄', () => {
    expect(sorted(narrowSubtaskTools(parent, { profile: 'exec' }))).toEqual(sorted(narrowSubtaskTools(parent, {})));
  });

  it('profile=research 收到只读集', () => {
    const got = sorted(narrowSubtaskTools(parent, { profile: 'research' }));
    expect(got).toEqual(['file_read', 'search_memory', 'web_search']);
    for (const name of got) expect(SUBTASK_RESEARCH_TOOLS.has(name)).toBe(true);
    expect(got).not.toContain('shell');
    expect(got).not.toContain('run_agent');
    expect(got).not.toContain('file_write');
  });

  it('tools 取交集，父集没有的名字落空，阻断集永远不给', () => {
    expect(sorted(narrowSubtaskTools(parent, { tools: ['web_search', 'shell', '不存在的工具'] }))).toEqual(['shell', 'web_search']);
    // 即使显式点名 ask_user（阻断集），也不会给
    expect(sorted(narrowSubtaskTools(parent, { tools: ['ask_user', 'web_search'] }))).toEqual(['web_search']);
  });

  it('tools 优先于 profile', () => {
    expect(sorted(narrowSubtaskTools(parent, { tools: ['shell'], profile: 'research' }))).toEqual(['shell']);
  });

  it('researchAllow 可注入覆盖缺省只读集', () => {
    const got = sorted(narrowSubtaskTools(parent, { profile: 'research' }, { researchAllow: new Set(['shell', 'web_search']) }));
    expect(got).toEqual(['shell', 'web_search']);
  });
});
